import { parseTriggers, estimateRunsPerDay } from "./triggers.js";
import { readFileSync } from "fs";
import { basename } from "path";
import type {
  RunnerType,
  StepEstimate,
  MatrixDimension,
  JobEstimate,
  WorkflowEstimate,
  CostRates,
} from "./types.js";

// Standard GitHub-hosted runner rates (USD), checked 2026-10-04.
// https://docs.github.com/en/billing/reference/actions-runner-pricing
const COST_RATES: CostRates = {
  ubuntu: 0.006,
  macos: 0.062,
  windows: 0.01,
  unknown: 0,
};

// Minimum billing increment is 1 minute per job
const BILLING_INCREMENT_SECONDS = 60;

/**
 * Step duration heuristics, as a range rather than a single number.
 *
 * Measured across 80 real steps from three repositories, the distribution is
 * bimodal rather than merely mis-centred. Checkout has a median of 1.0s and a
 * p75 of 15s. Setup has a median of 0.0s and a p90 of 7s. Generic steps run 6s
 * at the median and 49s at the maximum. No single value describes that, so a
 * point estimate is false precision no matter which value is chosen.
 *
 * The low end is a warm-cache run of a small project. The high end is a cold
 * cache or a large one. Where the workflow declares caching, the estimate is
 * weighted toward the low end, because that declaration is real evidence about
 * which mode the run is in.
 */
const STEP_DURATION_HEURISTICS: Array<{
  pattern: RegExp;
  low: number;
  high: number;
  label: string;
  /** True where a dependency cache materially changes the duration. */
  cacheSensitive?: boolean;
  /** True where the heuristic is meaningful only for an action reference. */
  usesOnly?: boolean;
}> = [
  {
    pattern: /^actions\/checkout(?:@|$)/i,
    low: 1,
    high: 25,
    label: "checkout",
    usesOnly: true,
  },
  {
    pattern: /(?:^|\s)actions\/setup-node(?:@|$)/i,
    low: 1,
    high: 25,
    label: "setup-node",
    cacheSensitive: true,
    usesOnly: true,
  },
  {
    pattern: /^actions\/setup-python(?:@[^\s]+)?$/i,
    low: 2,
    high: 20,
    label: "setup-python",
    cacheSensitive: true,
    usesOnly: true,
  },
  {
    pattern: /^actions\/setup-java(?:@[^\s]+)?$/i,
    low: 5,
    high: 35,
    label: "setup-java",
    cacheSensitive: true,
    usesOnly: true,
  },
  {
    pattern: /^actions\/setup-go(?:@|$)/i,
    low: 2,
    high: 20,
    label: "setup-go",
    cacheSensitive: true,
    usesOnly: true,
  },
  { pattern: /^actions\/cache(?:@|$)/i, low: 2, high: 20, label: "cache", usesOnly: true },
  {
    pattern: /^actions\/upload-artifact(?:@|$)/i,
    low: 3,
    high: 25,
    label: "upload-artifact",
    usesOnly: true,
  },
  {
    pattern: /^actions\/download-artifact(?:@|$)/i,
    low: 2,
    high: 20,
    label: "download-artifact",
    usesOnly: true,
  },
  {
    pattern: /^docker\/build-push-action(?:@|$)/i,
    low: 45,
    high: 300,
    label: "docker-build-push",
    cacheSensitive: true,
    usesOnly: true,
  },
  {
    pattern: /^docker\/login-action(?:@|$)/i,
    low: 1,
    high: 8,
    label: "docker-login",
    usesOnly: true,
  },
  { pattern: /^aws-actions\//i, low: 3, high: 25, label: "aws-action", usesOnly: true },
  { pattern: /^google-github-actions\//i, low: 3, high: 25, label: "gcp-action", usesOnly: true },
  { pattern: /^azure\//i, low: 3, high: 25, label: "azure-action", usesOnly: true },
  { pattern: /npm[ \t]+(ci|install)(?=$|[\s;&|()<>])/i, low: 15, high: 120, label: "npm-install", cacheSensitive: true },
  { pattern: /npm[ \t]+(run[ \t]+)?test(?=$|[\s;&|()<>])/i, low: 20, high: 300, label: "npm-test" },
  { pattern: /npm[ \t]+(run[ \t]+)?build(?=$|[\s;&|()<>])/i, low: 10, high: 180, label: "npm-build" },
  { pattern: /npm[ \t]+(run[ \t]+)?lint(?=$|[\s;&|()<>])/i, low: 5, high: 60, label: "npm-lint" },
  { pattern: /yarn[ \t]+(install|ci)(?=$|[\s;&|()<>])/i, low: 15, high: 120, label: "yarn-install", cacheSensitive: true },
  { pattern: /yarn[ \t]+(test|jest)(?=$|[\s;&|()<>])/i, low: 20, high: 300, label: "yarn-test" },
  { pattern: /yarn[ \t]+(?:run[ \t]+)?build(?=$|[\s;&|()<>])/i, low: 15, high: 150, label: "yarn-build" },
  { pattern: /pnpm[ \t]+(install|ci)(?=$|[\s;&|()<>])/i, low: 10, high: 100, label: "pnpm-install", cacheSensitive: true },
  { pattern: /pnpm[ \t]+test(?=$|[\s;&|()<>])/i, low: 20, high: 300, label: "pnpm-test" },
  { pattern: /pnpm[ \t]+build(?=$|[\s;&|()<>])/i, low: 15, high: 150, label: "pnpm-build" },
  { pattern: /pytest/i, low: 15, high: 300, label: "pytest" },
  { pattern: /go[ \t]+test/i, low: 20, high: 240, label: "go-test" },
  { pattern: /go[ \t]+build/i, low: 10, high: 150, label: "go-build" },
  { pattern: /cargo[ \t]+test/i, low: 45, high: 420, label: "cargo-test" },
  { pattern: /cargo[ \t]+build/i, low: 40, high: 360, label: "cargo-build" },
  { pattern: /mvn[ \t]+(test|verify)/i, low: 45, high: 400, label: "maven-test" },
  { pattern: /gradle[ \t]+(test|build)/i, low: 45, high: 400, label: "gradle-build" },
  { pattern: /terraform[ \t]+(plan|apply)/i, low: 15, high: 180, label: "terraform" },
  // Word-anchored. An unanchored /publish/i once matched a step named
  // "Published content identity scan", a shell one-liner measuring 0.1s.
  { pattern: /\bdeploy(s|ing|ment)?\b/i, low: 8, high: 90, label: "deploy" },
  { pattern: /\bpublish\b/i, low: 5, high: 45, label: "publish" },
  { pattern: /\bpush\b/i, low: 3, high: 30, label: "push" },
];

/** Generic shell steps: median 6s, p90 33s, max 49s across the measured sample. */
const GENERIC_STEP = { low: 0, high: 60 };

/**
 * Does the workflow declare a dependency cache?
 *
 * Either a setup-* action with `cache:` set, or an explicit actions/cache step.
 * This is the single strongest predictor of which mode a run lands in: a cached
 * `npm ci` measured 24s against 45s assumed for a cold one.
 */
export function detectsCaching(content: string): boolean {
  const lines = content.split("\n");
  if (lines.some((line) => /uses:\s*["']?actions\/cache(?:\/(?:restore|save))?(?:@|\s|["']|$)/i.test(stripInlineComment(line)))) {
    return true;
  }
  // `cache:` must be nested under the same setup-* step, not a later action.
  for (let i = 0; i < lines.length; i++) {
    const setupLine = stripInlineCommentPreservingIndent(lines[i]);
    const setup = /^(\s*)(?:-\s*)?uses:\s*["']?actions\/setup-[a-z]+(?:@|\s|["']|$)/i.exec(setupLine);
    if (!setup) continue;

    const setupIndent = setup[1].length;
    let stepIndent = setupIndent;
    if (!lines[i].trimStart().startsWith("-")) {
      for (let j = i - 1; j >= 0; j--) {
        if (lines[j].trim() === "" || lines[j].trim().startsWith("#")) continue;
        const previousIndent = lines[j].length - lines[j].trimStart().length;
        if (/^-\s/.test(lines[j].trimStart())) {
          stepIndent = previousIndent;
        }
        break;
      }
    }

    for (let j = i + 1; j < lines.length; j++) {
      const line = stripInlineCommentPreservingIndent(lines[j]);
      if (line.trim() === "" || line.trim().startsWith("#")) continue;
      const indent = line.length - line.trimStart().length;
      if (indent <= stepIndent && /^-\s/.test(line.trimStart())) break;
      if (indent <= stepIndent) break;
      const cache = /^\s+(?:cache|"cache"|'cache')\s*:\s*(\S+)/i.exec(line);
      if (cache) {
        const cacheValue = stripOuterQuotes(cache[1]).trim().toLowerCase();
        if (cacheValue !== "false" && cacheValue !== "null" && cacheValue !== "~" && cacheValue !== "") {
          return true;
        }
      }
    }
  }
  return false;
}

export interface DurationRange {
  low: number;
  high: number;
}

function estimateStepDuration(
  stepName: string,
  uses?: string,
  run?: string,
  cached = false
): DurationRange {
  const haystack = [stepName, uses ?? "", run ?? ""].join(" ").toLowerCase();

  for (const h of STEP_DURATION_HEURISTICS) {
    const value = h.usesOnly ? (uses ?? "") : haystack;
    if (h.pattern.test(value)) {
      // A declared cache is evidence the run is in the fast mode, so the upper
      // bound comes down rather than the whole range shifting.
      if (cached && h.cacheSensitive) {
        return { low: h.low, high: Math.round(h.low + (h.high - h.low) * 0.5) };
      }
      return { low: h.low, high: h.high };
    }
  }
  return { ...GENERIC_STEP };
}

function detectRunnerType(runsOn: string): RunnerType {
  const label = runsOn.toLowerCase();
  if (label.includes("self-hosted")) return "unknown";
  if (label.includes("ubuntu") || label.includes("linux")) return "ubuntu";
  if (label.includes("macos") || label.includes("mac-os") || label.includes("osx")) return "macos";
  if (label.includes("windows")) return "windows";
  return "unknown";
}

function rateFor(runner: RunnerType, selfHostedRate?: number): number {
  const validSelfHostedRate =
    selfHostedRate !== undefined &&
    Number.isFinite(selfHostedRate) &&
    selfHostedRate >= 0;

  return runner === "unknown"
    ? (validSelfHostedRate ? selfHostedRate : COST_RATES.unknown)
    : COST_RATES[runner];
}

function roundUpToMinute(seconds: number): number {
  return Math.max(
    BILLING_INCREMENT_SECONDS,
    Math.ceil(seconds / BILLING_INCREMENT_SECONDS) * BILLING_INCREMENT_SECONDS
  );
}

function calculateJobCost(
  seconds: number,
  runner: RunnerType,
  selfHostedRate?: number
): number {
  const billedSeconds = roundUpToMinute(seconds);
  const minutes = billedSeconds / 60;
  return safeCostProduct(minutes, rateFor(runner, selfHostedRate));
}

function safeCostProduct(left: number, right: number): number {
  const product = left * right;
  return Number.isFinite(product) ? product : Number.MAX_VALUE;
}

function safeCostSum(left: number, right: number): number {
  const sum = left + right;
  return Number.isFinite(sum) ? sum : Number.MAX_VALUE;
}

/**
 * Substitute matrix values into a `runs-on: ${{ matrix.os }}` label. Such a
 * job runs once per combination, each on its own runner, so the label resolves
 * to one concrete runner per combination. Returns null when the label is
 * already concrete or names a key the matrix does not define: there is nothing
 * to substitute then, and the job keeps a single runner type.
 */
function parseMatrixValueObject(
  entry: string,
  dimensionKeys: string[]
): Record<string, string> {
  const result: Record<string, string> = {};
  const parts = splitInlineValues(entry).map((p) => p.trim());
  for (let idx = 0; idx < parts.length; idx++) {
    const part = parts[idx];
    const colonIdx = part.indexOf(":");
    if (colonIdx !== -1) {
      const k = part.slice(0, colonIdx).trim();
      const v = part.slice(colonIdx + 1).trim().replace(/^['"]|['"]$/g, "");
      if (k) result[k] = v;
    } else if (idx < dimensionKeys.length) {
      const v = part.replace(/^['"]|['"]$/g, "");
      result[dimensionKeys[idx]] = v;
    }
  }
  return result;
}

function buildMatrixCombinations(
  matrix: MatrixDimension[]
): Array<Map<string, string>> {
  const dimensions = matrix.filter(
    (dim) => dim.key !== "include" && dim.key !== "exclude"
  );
  const dimensionKeys = dimensions.map((d) => d.key);
  const includeDim = matrix.find((dim) => dim.key === "include");
  const excludeDim = matrix.find((dim) => dim.key === "exclude");

  let combos: Array<Map<string, string>> = [];
  if (dimensions.length > 0) {
    combos = [new Map()];
    for (const dim of dimensions) {
      combos = combos.flatMap((combo) =>
        dim.values.map((value) => new Map(combo).set(dim.key, value))
      );
    }
  }

  if (excludeDim && combos.length > 0) {
    const excludeRules = excludeDim.values.map((v) =>
      parseMatrixValueObject(v, dimensionKeys)
    );
    combos = combos.filter((combo) => {
      for (const rule of excludeRules) {
        const keys = Object.keys(rule);
        if (keys.length === 0) continue;
        const matchesAll = keys.every(
          (k) => combo.has(k) && combo.get(k) === rule[k]
        );
        if (matchesAll) return false;
      }
      return true;
    });
  }

  if (includeDim) {
    const includeRules = includeDim.values.map((v) =>
      parseMatrixValueObject(v, dimensionKeys)
    );
    // GitHub evaluates every include rule against the combinations produced
    // by the base dimensions, not against combinations added by an earlier
    // include rule. Added properties may be overwritten, so keep a snapshot
    // of the original values for matching while mutating the live combos.
    const originalCombos = combos.map((combo) => new Map(combo));
    for (const rule of includeRules) {
      const keys = Object.keys(rule);
      if (keys.length === 0) continue;

      const matchingIndexes = originalCombos.flatMap((combo, index) => {
        for (const [k, v] of Object.entries(rule)) {
          if (combo.has(k) && combo.get(k) !== v) {
            return [];
          }
        }
        return [index];
      });

      if (matchingIndexes.length > 0) {
        for (const index of matchingIndexes) {
          const combo = combos[index];
          for (const [k, v] of Object.entries(rule)) {
            combo.set(k, v);
          }
        }
      } else {
        combos.push(new Map(Object.entries(rule)));
      }
    }
  }

  return combos;
}

/**
 * Substitute matrix values into a `runs-on: ${{ matrix.os }}` label. Such a
 * job runs once per combination, each on its own runner, so the label resolves
 * to one concrete runner per combination. Returns null when the label is
 * already concrete or names a key the matrix does not define: there is nothing
 * to substitute then, and the job keeps a single runner type.
 */
function resolveRunsOnLabels(
  runsOn: string,
  matrix: MatrixDimension[]
): string[] | null {
  const refs = [...runsOn.matchAll(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g)].map(
    (m) => m[1]
  );
  if (refs.length === 0) return null;
  const combos = buildMatrixCombinations(matrix);
  if (combos.length === 0) return null;
  for (const combo of combos) {
    if (refs.some((key) => !combo.has(key))) return null;
  }

  return combos.map((combo) =>
    runsOn.replace(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g, (_, key: string) =>
      combo.get(key) ?? ""
    )
  );
}

/**
 * The runner type reported for a matrix that spans several of them. There is
 * no single honest type, but the priciest one present dominates the high cost
 * bound and is what the expensive-runner hints exist to flag.
 */
function priciestRunnerType(
  types: RunnerType[],
  selfHostedRate?: number
): RunnerType {
  return types.reduce((best, t) =>
    rateFor(t, selfHostedRate) > rateFor(best, selfHostedRate) ? t : best
  );
}

function calculateMatrixJobCost(
  secondsPerCombination: number,
  matrixRunnerTypes: RunnerType[] | null,
  runner: RunnerType,
  matrixCombinations: number,
  selfHostedRate?: number
): number {
  if (matrixRunnerTypes) {
    // Every combination bills its own rounded minutes on its own runner, the
    // same path a single-runner job takes.
    return matrixRunnerTypes.reduce(
      (sum, t) => safeCostSum(sum, calculateJobCost(secondsPerCombination, t, selfHostedRate)),
      0
    );
  }
  return safeCostProduct(
    calculateJobCost(secondsPerCombination, runner, selfHostedRate),
    matrixCombinations
  );
}

// Minimal YAML parser for GitHub Actions workflow structure.
// Handles: top-level keys, jobs block, strategy.matrix, runs-on, steps (name/uses/run).
// Does not need to be a full YAML parser - only extracts what we need for cost estimation.

interface RawStep {
  name: string;
  uses?: string;
  run?: string;
}

interface RawJob {
  id: string;
  name: string;
  runsOn: string;
  steps: RawStep[];
  matrix: MatrixDimension[];
}

interface RawWorkflow {
  name: string;
  jobs: RawJob[];
}

function getIndent(line: string): number {
  // Treat leading tabs as spaces (1 tab = 2 spaces) and emit a warning once
  const expanded = line.replace(/^\t+/, (tabs) => "  ".repeat(tabs.length));
  return expanded.length - expanded.trimStart().length;
}

function expandTabs(line: string): string {
  return line.replace(/^\t+/, (tabs) => "  ".repeat(tabs.length));
}

function stripInlineComment(value: string): string {
  // A hash starts a YAML comment only outside a quoted scalar.
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quote === "'") {
      if (char === "'" && value[i + 1] === "'") {
        i++;
      } else if (char === "'") {
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (char === "\\") {
        i++;
      } else if (char === '"') {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "#" && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function stripInlineCommentPreservingIndent(value: string): string {
  const indentation = value.match(/^\s*/)?.[0] ?? "";
  return indentation + stripInlineComment(value);
}

const yamlSimpleEscapes = new Map<string, string>([
  ["n", "\n"],
  ["t", "\t"],
  ["r", "\r"],
  ["b", "\b"],
  ["f", "\f"],
  ["N", "\u0085"],
  ["0", "\0"],
  ["a", "\u0007"],
  ["e", "\u001b"],
  ["L", "\u2028"],
]);

function decodeDoubleQuotedScalar(value: string): string {
  let decoded = "";
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "\\" && i + 1 < value.length) {
      const next = value[i + 1];
      if (next === "\\" || next === '"' || next === "/") {
        decoded += next;
        i++;
        continue;
      }
      const escaped = yamlSimpleEscapes.get(next);
      if (escaped !== undefined) {
        decoded += escaped;
        i++;
        continue;
      }
      if (next === "x" && /^[0-9a-fA-F]{2}$/.test(value.slice(i + 2, i + 4))) {
        decoded += String.fromCharCode(parseInt(value.slice(i + 2, i + 4), 16));
        i += 3;
        continue;
      }
      if (next === "u" && /^[0-9a-fA-F]{4}$/.test(value.slice(i + 2, i + 6))) {
        decoded += String.fromCharCode(parseInt(value.slice(i + 2, i + 6), 16));
        i += 5;
        continue;
      }
      if (next === "U" && /^[0-9a-fA-F]{8}$/.test(value.slice(i + 2, i + 10))) {
        const codePoint = parseInt(value.slice(i + 2, i + 10), 16);
        if (codePoint <= 0x10ffff) {
          decoded += String.fromCodePoint(codePoint);
          i += 9;
          continue;
        }
      }
    }
    decoded += value[i];
  }
  return decoded;
}

function stripOuterQuotes(value: string): string {
  const first = value[0];
  const last = value[value.length - 1];
  if ((first === "'" || first === '"') && last === first) {
    const inner = value.slice(1, -1);
    return first === "'"
      ? inner.replace(/''/g, "'")
      : decodeDoubleQuotedScalar(inner);
  }
  return value;
}

function normalizeMatrixValue(value: string): string {
  const trimmed = value.trim();
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first === "'" || first === '"') && last === first && trimmed.slice(1, -1).includes(",")) {
    return trimmed;
  }
  return stripOuterQuotes(trimmed);
}

function splitInlineValues(value: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let depth = 0;

  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quote) {
      if (quote === '"' && char === "\\") {
        i++;
      } else if (quote === "'" && char === "'" && value[i + 1] === "'") {
        i++;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "[" || char === "{") {
      depth++;
    } else if (char === "]" || char === "}") {
      depth--;
    } else if (char === "," && depth === 0) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

function flowSequenceBalance(value: string): number {
  let balance = 0;
  let quote: string | null = null;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quote) {
      if (quote === '"' && char === "\\") {
        i++;
      } else if (quote === "'" && char === "'" && value[i + 1] === "'") {
        i++;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === "[") balance++;
    else if (char === "]") balance--;
  }
  return balance;
}

function parseMatrixValues(lines: string[], startIndex: number, indent: number): string[] {
  const values: string[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const line = expandTabs(lines[i]);
    if (line.trim() === "" || line.trim().startsWith("#")) {
      i++;
      continue;
    }
    const lineIndent = getIndent(line);
    if (lineIndent < indent) break;
    if (lineIndent === indent && /^-(?:\s|$)/.test(line.trimStart())) {
      const rawValue = stripInlineComment(line.trimStart().slice(1).trim());
      const val = stripOuterQuotes(rawValue);
      const isQuotedEmptyValue = /^(['"])\1$/.test(rawValue);
      const isBareEmptyValue = rawValue === "";
      if (val !== "" || isQuotedEmptyValue || isBareEmptyValue) values.push(val);
    }
    i++;
  }

  return values;
}

function parseInlineArray(value: string): string[] {
  // Parse [a, b, c] or [1, 2, 3] or [{ os: windows, node: 20 }]
  const match = value.match(/^\[(.*)\]$/);
  if (!match) return [];
  const inner = match[1];
  const parts = splitInlineValues(inner);
  if (parts.some((part) => part.trimStart().startsWith("{"))) {
    const objects = parts
      .map((part) => part.trim().match(/^\{(.+)\}$/)?.[1].trim())
      .filter((object): object is string => object !== undefined);
    if (objects.length > 0) {
      return objects.map((obj) =>
        splitInlineValues(obj)
          .map((pair) => {
            const colonIdx = pair.indexOf(":");
            if (colonIdx !== -1) {
              const k = stripOuterQuotes(pair.slice(0, colonIdx).trim());
              const v = normalizeMatrixValue(stripInlineComment(pair.slice(colonIdx + 1)));
              return `${k}: ${v}`;
            }
            return pair.trim();
          })
          .join(", ")
      );
    }
  }
  return parts
    // Keep empty items inside a flow sequence as empty matrix values, while
    // ignoring the empty item created by a trailing comma.
    .filter((v, index) => !(index === parts.length - 1 && v.trim() === ""))
    .map((v) => stripOuterQuotes(stripInlineComment(v.trim())));
}

function parseInlineMatrix(value: string): MatrixDimension[] {
  const match = value.match(/^\{(.+)\}$/);
  if (!match) return [];

  const dimensions: MatrixDimension[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | null = null;
  const entries: string[] = [];

  for (let i = 0; i < match[1].length; i++) {
    const char = match[1][i];
    if (quote) {
      if (quote === '"' && char === "\\") {
        i++;
      } else if (quote === "'" && char === "'" && match[1][i + 1] === "'") {
        i++;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === "[") depth++;
    else if (char === "]") depth--;
    else if (char === "," && depth === 0) {
      entries.push(match[1].slice(start, i));
      start = i + 1;
    }
  }
  entries.push(match[1].slice(start));

  for (const entry of entries) {
    const colonIndex = entry.indexOf(":");
    if (colonIndex === -1) continue;
    const key = stripOuterQuotes(entry.slice(0, colonIndex).trim());
    const rawValue = entry.slice(colonIndex + 1).trim();
    const values = parseInlineArray(rawValue);
    if (key && (values.length > 0 || /^\[\s*\]$/.test(rawValue))) {
      dimensions.push({ key, values });
    }
  }
  return dimensions;
}

function parseInlineStrategyMatrix(value: string): MatrixDimension[] {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return [];

  for (const entry of splitInlineValues(trimmed.slice(1, -1))) {
    const colonIndex = entry.indexOf(":");
    if (colonIndex === -1) continue;
    const key = stripOuterQuotes(entry.slice(0, colonIndex).trim());
    if (key === "matrix") {
      return parseInlineMatrix(entry.slice(colonIndex + 1).trim());
    }
  }
  return [];
}

function parseMatrixIncludeExclude(
  lines: string[],
  startIndex: number,
  minIndent: number
): { values: string[]; nextIndex: number } {
  const values: string[] = [];
  let i = startIndex;
  let currentItem: Record<string, string> | null = null;
  let itemIndent = -1;

  function flushCurrent() {
    if (currentItem && Object.keys(currentItem).length > 0) {
      const formatted = Object.entries(currentItem)
        .map(([k, v]) => `${k}: ${v}`)
        .join(", ");
      values.push(formatted);
    }
    currentItem = null;
  }

  while (i < lines.length) {
    const rawLine = expandTabs(lines[i]);
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      i++;
      continue;
    }
    const lineIndent = getIndent(rawLine);
    if (lineIndent < minIndent) break;

    if (/^-(?:\s|$)/.test(trimmed)) {
      flushCurrent();
      itemIndent = lineIndent;
      currentItem = {};
      const afterDash = stripInlineComment(trimmed.slice(1).trim());
      if (afterDash.startsWith("{") && afterDash.endsWith("}")) {
        const inner = afterDash.slice(1, -1);
        for (const pair of splitInlineValues(inner)) {
          const colonIdx = pair.indexOf(":");
          if (colonIdx !== -1) {
            const k = stripOuterQuotes(pair.slice(0, colonIdx).trim());
            const v = normalizeMatrixValue(stripInlineComment(pair.slice(colonIdx + 1)));
            if (k) currentItem[k] = v;
          }
        }
      } else {
        const colonIdx = afterDash.indexOf(":");
        if (colonIdx !== -1) {
          const k = stripOuterQuotes(afterDash.slice(0, colonIdx).trim());
          const v = normalizeMatrixValue(stripInlineComment(afterDash.slice(colonIdx + 1)));
          if (k) currentItem[k] = v;
        } else if (afterDash !== "") {
          currentItem["value"] = afterDash.replace(/^['"]|['"]$/g, "");
        }
      }
      i++;
      continue;
    }

    if (currentItem && itemIndent !== -1 && lineIndent > itemIndent) {
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx !== -1) {
        const k = stripOuterQuotes(trimmed.slice(0, colonIdx).trim());
        const v = normalizeMatrixValue(stripInlineComment(trimmed.slice(colonIdx + 1)));
        if (k) currentItem[k] = v;
      }
      i++;
      continue;
    }

    break;
  }

  flushCurrent();
  return { values, nextIndex: i };
}

/**
 * Detect the indent unit used in this YAML file by examining the first key
 * found inside the jobs: block. Returns the number of spaces per indent level.
 * Falls back to 2 if detection fails.
 */
function detectJobIndent(lines: string[], jobsStart: number): number {
  for (let j = jobsStart; j < lines.length; j++) {
    const line = expandTabs(lines[j]);
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    // This is the first non-blank line after jobs:
    const indent = getIndent(line);
    if (indent > 0) return indent;
    // If indent is 0, we've hit a top-level key - no jobs found
    break;
  }
  return 2;
}

function detectIndentUnit(lines: string[], jobsStart: number, jobIndent: number): number {
  let foundJob = false;
  for (let j = jobsStart; j < lines.length; j++) {
    const line = expandTabs(lines[j]);
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const indent = getIndent(line);
    if (!foundJob) {
      if (indent === jobIndent) foundJob = true;
      continue;
    }
    if (indent > jobIndent) return indent - jobIndent;
    if (indent === jobIndent) continue;
    break;
  }
  return 2;
}

/**
 * Check whether a line contains a tab character at the start (before expansion).
 * Used to emit a one-time warning.
 */
function hasLeadingTab(line: string): boolean {
  return line.length > 0 && line[0] === "\t";
}

function parseWorkflowYaml(content: string): RawWorkflow {
  const rawLines = content.replace(/^\uFEFF/, "").split("\n");

  // Warn once if tabs are used for indentation
  const tabLine = rawLines.findIndex(hasLeadingTab);
  if (tabLine !== -1) {
    process.stderr.write(
      `Warning: tab indentation detected (line ${tabLine + 1}). Tabs have been converted to spaces.\n`
    );
  }

  // Work with tab-expanded lines throughout
  const lines = rawLines.map(expandTabs);

  const workflow: RawWorkflow = { name: "", jobs: [] };

  // Extract top-level name
  for (let j = 0; j < lines.length; j++) {
    const line = lines[j];
    if (/^(?:name|"name"|'name')\s*:\s*/.test(line)) {
      workflow.name = stripOuterQuotes(
        stripInlineComment(line.replace(/^(?:name|"name"|'name')\s*:\s*/, ""))
      );
      break;
    }
  }

  // Find jobs: block
  let jobsStart = -1;
  for (let j = 0; j < lines.length; j++) {
    if (/^(?:jobs|"jobs"|'jobs')\s*:\s*(?:#.*)?$/.test(lines[j])) {
      jobsStart = j + 1;
      break;
    }
  }

  if (jobsStart === -1) return workflow;

  // Detect the indentation unit used under jobs:
  const jobIndent = detectJobIndent(lines, jobsStart);
  const indentUnit = detectIndentUnit(lines, jobsStart, jobIndent);
  // Children of job entries are one additional indent level deeper
  const jobChildIndent = jobIndent + indentUnit;
  const strategyIndent = jobChildIndent + indentUnit;
  const matrixIndent = strategyIndent + indentUnit;
  const matrixKeyIndent = matrixIndent;
  const matrixValueIndent = matrixKeyIndent + indentUnit;
  const stepListIndent = jobChildIndent + indentUnit;
  const stepPropIndent = stepListIndent + indentUnit;

  let i = jobsStart;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === "" || line.trim().startsWith("#")) {
      i++;
      continue;
    }

    const indent = getIndent(line);

    // Job-level keys are at jobIndent and look like "  job-id:"
    // Must be exactly at job indent and be a key (no leading dash)
    const jobKey = /^(?:"([\w-]+)"|'([\w-]+)'|(\w[\w-]*))\s*:\s*(?:#.*)?$/.exec(line.trimStart());
    if (
      indent === jobIndent &&
      jobKey !== null
    ) {
      const jobId = jobKey[1] ?? jobKey[2] ?? jobKey[3];
      const job: RawJob = {
        id: jobId,
        name: jobId,
        runsOn: "ubuntu-latest",
        steps: [],
        matrix: [],
      };

      i++;

      // Parse job body - lines at indent > jobIndent belong to this job
      while (i < lines.length) {
        const jobLine = lines[i];

        if (jobLine.trim() === "" || jobLine.trim().startsWith("#")) {
          i++;
          continue;
        }

        const jobLineIndent = getIndent(jobLine);

        // End of this job (next job at same indent, or top-level key)
        if (jobLineIndent <= jobIndent) break;

        // Job name override - at jobChildIndent
        if (
          jobLineIndent === jobChildIndent &&
          /^(?:name|"name"|'name')\s*:\s*/.test(jobLine.trimStart())
        ) {
          job.name = stripOuterQuotes(
            stripInlineComment(
              jobLine.trimStart().replace(/^(?:name|"name"|'name')\s*:\s*/, "")
            )
          );
          i++;
          continue;
        }

        // runs-on - at jobChildIndent
        if (
          jobLineIndent === jobChildIndent &&
          /^(?:runs-on|"runs-on"|'runs-on')\s*:\s*/.test(jobLine.trimStart())
        ) {
          const inlineRunsOn = stripInlineComment(
            jobLine.trimStart().replace(/^(?:runs-on|"runs-on"|'runs-on')\s*:\s*/, "")
          );
          job.runsOn = stripOuterQuotes(inlineRunsOn);
          i++;

          if (/^\[.*\]$/.test(inlineRunsOn)) {
            const labels = splitInlineValues(inlineRunsOn.slice(1, -1))
              .map((label) => stripOuterQuotes(stripInlineComment(label.trim())))
              .filter((label) => label !== "");
            if (labels.length > 0) job.runsOn = labels.join(", ");
          } else if (inlineRunsOn === "") {
            const labels: string[] = [];
            let labelIndent: number | null = null;
            while (i < lines.length) {
              const labelLine = lines[i];
              if (labelLine.trim() === "" || labelLine.trim().startsWith("#")) {
                i++;
                continue;
              }
              const indent = getIndent(labelLine);
              const item = /^-\s*(.+)$/.exec(labelLine.trimStart());
              if (indent < jobChildIndent || !item) break;
              if (labelIndent === null) labelIndent = indent;
              if (indent !== labelIndent) break;
              labels.push(stripOuterQuotes(stripInlineComment(item[1])));
              i++;
            }
            if (labels.length > 0) job.runsOn = labels.join(", ");
          }
          continue;
        }

        // strategy: - at jobChildIndent
        const strategyMatch = jobLine.trimStart().match(
          /^(?:strategy|"strategy"|'strategy')\s*:\s*(.*)$/
        );
        if (jobLineIndent === jobChildIndent && strategyMatch) {
          const strategyValue = stripInlineComment(strategyMatch[1]);
          const inlineMatrix = parseInlineStrategyMatrix(strategyValue);
          if (inlineMatrix.length > 0) {
            job.matrix.push(...inlineMatrix);
            i++;
            continue;
          }
          if (strategyValue !== "") {
            i++;
            continue;
          }
          i++;
          while (i < lines.length) {
            const stratLine = lines[i];
            if (stratLine.trim() === "" || stratLine.trim().startsWith("#")) {
              i++;
              continue;
            }
            if (getIndent(stratLine) <= jobChildIndent) break;

            if (
              getIndent(stratLine) === strategyIndent &&
              /^(?:matrix|"matrix"|'matrix')\s*:\s*(?:#.*)?$/.test(stratLine.trimStart())
            ) {
              i++;
              matrixLines: while (i < lines.length) {
                const matLine = lines[i];
                if (matLine.trim() === "" || matLine.trim().startsWith("#")) {
                  i++;
                  continue;
                }
                if (getIndent(matLine) <= strategyIndent) break;

                const matContent = stripInlineComment(matLine).trimStart();

                // Matrix key: [values] (inline)
                const inlineMatch = matContent
                  .match(/^(?:"([\w-]+)"|'([\w-]+)'|([\w-]+))\s*:\s*(\[.*\])/);
                if (inlineMatch && getIndent(matLine) === matrixKeyIndent) {
                  const key = inlineMatch[1] ?? inlineMatch[2] ?? inlineMatch[3];
                  const values = parseInlineArray(inlineMatch[4]);
                  job.matrix.push({ key, values });
                  i++;
                  continue;
                }

                const flowStart = matContent.match(
                  /^(?:"([\w-]+)"|'([\w-]+)'|([\w-]+))\s*:\s*(\[.*)$/
                );
                if (flowStart && getIndent(matLine) === matrixKeyIndent) {
                  const key = flowStart[1] ?? flowStart[2] ?? flowStart[3];
                  let flowValue = flowStart[4];
                  i++;
                  while (flowSequenceBalance(flowValue) > 0 && i < lines.length) {
                    const nextLine = stripInlineComment(lines[i]).trim();
                    flowValue += ` ${nextLine}`;
                    i++;
                  }
                  if (flowSequenceBalance(flowValue) === 0) {
                    const values = parseInlineArray(flowValue);
                    if (values.length > 0 || /^\[\s*\]$/.test(flowValue)) {
                      job.matrix.push({ key, values });
                    }
                  }
                  continue;
                }

                // Matrix key: (block list)
                const blockMatch = matContent
                  .match(/^(?:"([\w-]+)"|'([\w-]+)'|([\w-]+))\s*:\s*$/);
                if (blockMatch && getIndent(matLine) === matrixKeyIndent) {
                  const key = blockMatch[1] ?? blockMatch[2] ?? blockMatch[3];
                  i++;
                  if (key === "include" || key === "exclude") {
                    const parsed = parseMatrixIncludeExclude(
                      lines,
                      i,
                      matrixKeyIndent
                    );
                    if (parsed.values.length > 0) {
                      job.matrix.push({ key, values: parsed.values });
                    }
                    i = parsed.nextIndex;
                    continue;
                  }
                  let flowIndex = i;
                  while (flowIndex < lines.length) {
                    const flowLine = lines[flowIndex];
                    if (flowLine.trim() === "" || flowLine.trim().startsWith("#")) {
                      flowIndex++;
                      continue;
                    }
                    const flowStart = stripInlineComment(flowLine).trim();
                    if (!flowStart.startsWith("[")) break;

                    let flowValue = flowStart;
                    flowIndex++;
                    while (flowSequenceBalance(flowValue) > 0 && flowIndex < lines.length) {
                      const nextLine = stripInlineComment(lines[flowIndex]).trim();
                      flowValue += ` ${nextLine}`;
                      flowIndex++;
                    }
                    if (flowSequenceBalance(flowValue) === 0) {
                      const values = parseInlineArray(flowValue);
                      if (values.length > 0 || /^\[\s*\]$/.test(flowValue)) {
                        job.matrix.push({ key, values });
                        i = flowIndex;
                        continue matrixLines;
                      }
                    }
                    break;
                  }
                  let valueIndent = matrixValueIndent;
                  for (let j = i; j < lines.length; j++) {
                    const valueLine = lines[j];
                    if (valueLine.trim() === "" || valueLine.trim().startsWith("#")) continue;
                    if (
                      getIndent(valueLine) >= matrixKeyIndent &&
                      /^-(?:\s|$)/.test(valueLine.trimStart())
                    ) {
                      valueIndent = getIndent(valueLine);
                    }
                    break;
                  }
                  const values = parseMatrixValues(lines, i, valueIndent);
                  // Advance i past the list items
                  while (i < lines.length) {
                    const vl = lines[i];
                    if (vl.trim() === "" || vl.trim().startsWith("#")) {
                      i++;
                      continue;
                    }
                    if (
                      getIndent(vl) < valueIndent ||
                      !/^-(?:\s|$)/.test(vl.trimStart())
                    )
                      break;
                    i++;
                  }
                  if (values.length > 0) {
                    job.matrix.push({ key, values });
                  }
                  continue;
                }

                i++;
              }
              continue;
            }

            const inlineMatrix = stratLine
              .trimStart();
            const inlineMatrixMatch = stripInlineComment(inlineMatrix)
              .match(/^(?:matrix|"matrix"|'matrix')\s*:\s*(\{.*\})\s*$/);
            if (inlineMatrixMatch && getIndent(stratLine) === strategyIndent) {
              job.matrix.push(...parseInlineMatrix(inlineMatrixMatch[1]));
              i++;
              continue;
            }

            i++;
          }
          continue;
        }

        // steps: - at jobChildIndent
        if (
          jobLineIndent === jobChildIndent &&
          /^(?:steps|"steps"|'steps')\s*:\s*(?:#.*)?$/.test(jobLine.trimStart())
        ) {
          i++;
          let currentStep: Partial<RawStep> | null = null;
          let activeStepListIndent = stepListIndent;
          let activeStepPropIndent = stepPropIndent;

          while (i < lines.length) {
            const stepLine = lines[i];

            if (stepLine.trim() === "" || stepLine.trim().startsWith("#")) {
              i++;
              continue;
            }

            const stepIndent = getIndent(stepLine);

            // YAML also permits an indentless sequence under a mapping key:
            // `steps:` followed by list items at the key's indentation.
            // In that form step properties are one indent unit below the
            // list item rather than at the usual stepPropIndent.
            if (
              stepIndent === jobChildIndent &&
              /^-(?:\s|$)/.test(stepLine.trimStart())
            ) {
              activeStepListIndent = jobChildIndent;
              activeStepPropIndent = jobChildIndent + indentUnit;
            }

            if (stepIndent < jobChildIndent) break;

            // New step item - list items use the workflow's sequence indentation.
            if (
              stepIndent === activeStepListIndent &&
              /^-(?:\s|$)/.test(stepLine.trimStart())
            ) {
              if (currentStep) {
                job.steps.push({
                  name: currentStep.name ?? "unnamed step",
                  uses: currentStep.uses,
                  run: currentStep.run,
                });
              }
              currentStep = {};

              // Check for inline key on same line as dash: "- uses: actions/checkout@v4"
              const inlineKey = stepLine.trimStart().replace(/^-\s*/, "");
              const keyMatch = inlineKey.match(
                /^(?:"(name|uses|run)"|'(name|uses|run)'|(name|uses|run))\s*:\s*(.*)/
              );
              if (keyMatch) {
                const key = (keyMatch[1] ?? keyMatch[2] ?? keyMatch[3]) as "name" | "uses" | "run";
                let val = stripOuterQuotes(stripInlineComment(keyMatch[4]));
                let consumedBlock = false;
                if (key === "run" && /^([|>])([+-]?\d*|\d*[+-]?)$/.test(val)) {
                  const preserveLineBreaks = val.startsWith("|");
                  consumedBlock = true;
                  val = "";
                  i++;
                  while (i < lines.length) {
                    const runLine = lines[i];
                  if (runLine.trim() === "") {
                      val += "\n";
                      i++;
                      continue;
                    }
                    if (getIndent(runLine) <= activeStepPropIndent) break;
                    val += preserveLineBreaks
                      ? "\n" + runLine.trim()
                      : (val.endsWith("\n") ? "" : " ") + runLine.trim();
                    i++;
                  }
                  val = val.trim();
                }
                currentStep[key] = val;
                if (!consumedBlock) i++;
              } else {
                i++;
              }
              continue;
            }

            // Step properties at stepPropIndent (jobIndent * 4)
            if (stepIndent === activeStepPropIndent && currentStep !== null) {
              const propMatch = stepLine
                .trimStart()
                .match(
                  /^(?:"(name|uses|run)"|'(name|uses|run)'|(name|uses|run))\s*:\s*(.*)/
                );
              if (propMatch) {
                const key = (propMatch[1] ?? propMatch[2] ?? propMatch[3]) as "name" | "uses" | "run";
                let val = stripOuterQuotes(stripInlineComment(propMatch[4]));

                // Handle multi-line run blocks (pipe | or folded > with optional chomping or indent indicator)
                if (/^([|>])([+-]?\d*|\d*[+-]?)$/.test(val)) {
                  const preserveLineBreaks = val.startsWith("|");
                  val = "";
                  i++;
                  while (i < lines.length) {
                    const runLine = lines[i];
                    // Blank lines are valid inside a block scalar - include them
                    // and only stop when we see a non-blank line at <= stepPropIndent
                    if (runLine.trim() === "") {
                      val += "\n";
                      i++;
                      continue;
                    }
                    if (getIndent(runLine) <= activeStepPropIndent) break;
                    val += preserveLineBreaks
                      ? "\n" + runLine.trim()
                      : (val.endsWith("\n") ? "" : " ") + runLine.trim();
                    i++;
                  }
                  val = val.trim();
                } else {
                  i++;
                }
                currentStep[key] = val;
                continue;
              }
            }

            i++;
          }

          // Push last step
          if (
            currentStep &&
            ("name" in currentStep || "uses" in currentStep || "run" in currentStep)
          ) {
            job.steps.push({
              name: currentStep.name ?? "unnamed step",
              uses: currentStep.uses,
              run: currentStep.run,
            });
          }

          continue;
        }

        i++;
      }

      workflow.jobs.push(job);
      continue;
    }

    i++;
  }

  return workflow;
}

/**
 * Compute the total number of matrix combinations.
 *
 * In GitHub Actions, include and exclude blocks adjust combinations rather
 * than defining cartesian dimensions. Base dimensions expand first, exclusions
 * prune matching combinations, and inclusions add new combinations or merge
 * properties.
 */
function computeMatrixCombinations(matrix: MatrixDimension[]): number {
  if (matrix.length === 0) return 1;
  const combos = buildMatrixCombinations(matrix);
  return combos.length;
}

function generateHints(jobs: JobEstimate[]): string[] {
  const hints: string[] = [];

  // Detect missing cache steps
  for (const job of jobs) {
    const hasCache = job.steps.some(
      (s) =>
        /(?:^|["'])actions\/cache(?:\/(?:restore|save))?(?:@|["']|$)/i.test(s.uses ?? "") ||
        s.name.toLowerCase().includes("cache") ||
        /(?:^|["'])actions\/setup-node(?:@|["']|$)/i.test(s.uses ?? "") // setup-node has built-in cache option
    );
    const hasInstall = job.steps.some(
      (s) =>
        /npm[ \t]+(ci|install)(?=$|[\s;&|()<>])/i.test(s.run ?? "") ||
        /yarn[ \t]+(install|ci)(?=$|[\s;&|()<>])/i.test(s.run ?? "") ||
        /pnpm[ \t]+(install)(?=$|[\s;&|()<>])/i.test(s.run ?? "")
    );
    if (hasInstall && !hasCache) {
      hints.push(
        `Job "${job.name}": Add actions/cache or use setup-node's built-in cache to speed up dependency installs.`
      );
    }
  }

  // Detect large matrices
  for (const job of jobs) {
    if (job.matrixCombinations >= 6) {
      hints.push(
        `Job "${job.name}": Matrix has ${job.matrixCombinations} combinations. Consider reducing matrix dimensions or using fail-fast: false only when necessary.`
      );
    }
  }

  // Detect macOS runners (10x cost vs ubuntu)
  const macosJobs = jobs.filter((j) => j.runner === "macos");
  if (macosJobs.length > 0) {
    hints.push(
      `Jobs [${macosJobs.map((j) => j.name).join(", ")}] use macOS runners (10x cost vs ubuntu). Run only required tests on macOS.`
    );
  }

  // Detect windows runners (2x cost vs ubuntu)
  const winJobs = jobs.filter((j) => j.runner === "windows");
  if (winJobs.length > 0) {
    hints.push(
      `Jobs [${winJobs.map((j) => j.name).join(", ")}] use Windows runners (2x cost vs ubuntu). Consider limiting cross-platform jobs.`
    );
  }

  // Detect no path filters on push triggers (cannot detect easily from job level, just a general hint)
  if (jobs.length > 3) {
    hints.push(
      "Consider adding path filters (on.push.paths) to skip workflows when unrelated files change."
    );
  }

  return hints;
}

export function estimateWorkflow(
  filePath: string,
  pushesPerDay: number,
  selfHostedRate?: number
): WorkflowEstimate {
  const content = readFileSync(filePath, "utf-8");
  const raw = parseWorkflowYaml(content);

  // Read once for the whole file: the cache declaration tells us which mode
  // the run is likely in, and it is already in the YAML being parsed.
  const cached = detectsCaching(content);

  const jobEstimates: JobEstimate[] = [];

  for (const rawJob of raw.jobs) {
    // A `runs-on: ${{ matrix.os }}` label means each combination lands on its
    // own runner, so the runner type has to be resolved per combination before
    // any rate is applied. Reading the literal expression instead billed the
    // whole matrix at the unknown rate, $0 by default, and ignored macOS and
    // Windows combinations entirely.
    const matrixRunnerTypes = resolveRunsOnLabels(rawJob.runsOn, rawJob.matrix)?.map(
      detectRunnerType
    ) ?? null;
    const runner = matrixRunnerTypes
      ? priciestRunnerType(matrixRunnerTypes, selfHostedRate)
      : detectRunnerType(rawJob.runsOn);

    const steps: StepEstimate[] = rawJob.steps.map((s) => {
      const r = estimateStepDuration(s.name, s.uses, s.run, cached);
      return {
        name: s.name,
        uses: s.uses,
        run: s.run,
        estimatedSeconds: Math.round((r.low + r.high) / 2),
        estimatedSecondsLow: r.low,
        estimatedSecondsHigh: r.high,
      };
    });

    // If no steps were detected, assume a minimal job time
    const totalSecondsPerMatrix =
      steps.length > 0 ? steps.reduce((sum, s) => sum + s.estimatedSeconds, 0) : 60;
    const lowSecondsPerMatrix =
      steps.length > 0 ? steps.reduce((sum, s) => sum + s.estimatedSecondsLow, 0) : 30;
    const highSecondsPerMatrix =
      steps.length > 0 ? steps.reduce((sum, s) => sum + s.estimatedSecondsHigh, 0) : 120;

    const matrixCombinations = computeMatrixCombinations(rawJob.matrix);
    const totalSeconds = totalSecondsPerMatrix * matrixCombinations;
    // The cost bounds take the same billing path as the midpoint: rounding to
    // whole minutes and the runner's own rate, applied per job. Converting raw
    // workflow seconds to minutes would re-bill every job at the ubuntu rate
    // without per-job rounding, and the summary would disagree with the job
    // rows above it.
    const costPerRun = calculateMatrixJobCost(
      totalSecondsPerMatrix, matrixRunnerTypes, runner, matrixCombinations, selfHostedRate
    );
    const costPerRunLow = calculateMatrixJobCost(
      lowSecondsPerMatrix, matrixRunnerTypes, runner, matrixCombinations, selfHostedRate
    );
    const costPerRunHigh = calculateMatrixJobCost(
      highSecondsPerMatrix, matrixRunnerTypes, runner, matrixCombinations, selfHostedRate
    );

    jobEstimates.push({
      id: rawJob.id,
      name: rawJob.name,
      runner,
      runnerLabel: rawJob.runsOn,
      steps,
      matrix: rawJob.matrix,
      matrixCombinations,
      estimatedSecondsPerMatrix: totalSecondsPerMatrix,
      estimatedSecondsLowPerMatrix: lowSecondsPerMatrix,
      estimatedSecondsHighPerMatrix: highSecondsPerMatrix,
      estimatedTotalSeconds: totalSeconds,
      estimatedCostUsd: costPerRun,
      estimatedCostUsdLow: costPerRunLow,
      estimatedCostUsdHigh: costPerRunHigh,
    });
  }

  const totalSeconds = jobEstimates.reduce((sum, j) => sum + j.estimatedTotalSeconds, 0);
  const totalSecondsLow = jobEstimates.reduce(
    (sum, j) => sum + j.estimatedSecondsLowPerMatrix * j.matrixCombinations, 0);
  const totalSecondsHigh = jobEstimates.reduce(
    (sum, j) => sum + j.estimatedSecondsHighPerMatrix * j.matrixCombinations, 0);
  const costPerRun = jobEstimates.reduce((sum, j) => safeCostSum(sum, j.estimatedCostUsd), 0);
  const costPerRunLow = jobEstimates.reduce((sum, j) => safeCostSum(sum, j.estimatedCostUsdLow), 0);
  const costPerRunHigh = jobEstimates.reduce((sum, j) => safeCostSum(sum, j.estimatedCostUsdHigh), 0);
  // Cost per run is only half the picture. How often the workflow actually
  // fires comes from its own on: block, so a weekly cron is no longer billed as
  // if it ran with every push.
  const triggers = parseTriggers(content);
  const frequency = estimateRunsPerDay(triggers, pushesPerDay);
  const costPerDay = safeCostProduct(costPerRun, frequency.runsPerDay);
  const costPerMonth = safeCostProduct(costPerDay, 30.44);

  const hints = generateHints(jobEstimates);

  return {
    file: basename(filePath),
    workflowName: raw.name || basename(filePath),
    jobs: jobEstimates,
    totalEstimatedSeconds: totalSeconds,
    totalEstimatedSecondsLow: totalSecondsLow,
    totalEstimatedSecondsHigh: totalSecondsHigh,
    cachingDetected: cached,
    totalEstimatedCostPerRun: costPerRun,
    totalEstimatedCostPerRunLow: costPerRunLow,
    totalEstimatedCostPerRunHigh: costPerRunHigh,
    totalEstimatedCostPerDay: costPerDay,
    totalEstimatedCostPerMonth: costPerMonth,
    runsPerDay: frequency.runsPerDay,
    frequencyBasis: frequency.basis,
    triggers: triggers.names,
    hints,
  };
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0s";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m === 0) return `${s}s`;
  if (s === 0) return `${m}m`;
  return `${m}m ${s}s`;
}

export { COST_RATES };
export type { WorkflowEstimate, JobEstimate, StepEstimate, MatrixDimension, RunnerType, CostRates };

// Exported for tests: the loose verb matchers are a known false-positive risk.
export const estimateStepDurationForTest = estimateStepDuration;

/** Exported for tests. */
export const detectsCachingForTest = detectsCaching;
export const computeMatrixCombinationsForTest = computeMatrixCombinations;
