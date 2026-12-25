/**
 * Trigger parsing and run-frequency estimation.
 *
 * Cost per run is only half of a cost estimate; the other half is how often a
 * workflow runs. Applying a flat "pushes per day" to every workflow bills a
 * weekly cron as if it fired ten times a day, which on a real repository
 * reported ninety-eight dollars a month against a true figure of about two.
 *
 * The trigger is already in the YAML being parsed, so it is read here.
 */

export interface WorkflowTriggers {
  /** Cron expressions from the schedule: trigger. */
  crons: string[];
  /** Any of push, pull_request, pull_request_target. */
  hasPushLike: boolean;
  /** Only manual or unpredictable triggers such as workflow_dispatch. */
  manualOnly: boolean;
  /** Trigger names as written, for reporting. */
  names: string[];
}

const PUSH_LIKE = new Set(["push", "pull_request", "pull_request_target"]);

/** Triggers that fire on a cadence nobody can predict from the YAML alone. */
const UNPREDICTABLE = new Set([
  "workflow_dispatch",
  "workflow_call",
  "repository_dispatch",
]);

function stripInlineComment(value: string, initialQuote: "'" | '"' | null = null): string {
  let quote: "'" | '"' | null = initialQuote;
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

function flowQuoteState(value: string): "'" | '"' | null {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quote) {
      if (char === quote && (quote === "'" || !isEscaped(value, i))) quote = null;
    } else if (char === "'" || char === '"') {
      quote = char;
    }
  }
  return quote;
}

function flowBraceBalance(value: string): number {
  let balance = 0;
  let quote: string | null = null;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quote) {
      if (char === quote && (quote === "'" || !isEscaped(value, i))) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "{") {
      balance++;
    } else if (char === "}") {
      balance--;
    }
  }
  return balance;
}

function isEscaped(value: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && value[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1;
}

function parseFlowMappingKeys(value: string): string[] {
  const inner = value.slice(1, -1);
  const keys: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | null = null;

  const addKey = (entry: string) => {
    const match = /^(?:"([a-z_]+)"|'([a-z_]+)'|([a-z_]+))\s*:/.exec(entry.trim());
    const key = match?.[1] ?? match?.[2] ?? match?.[3];
    if (key) keys.push(key);
  };

  for (let i = 0; i < inner.length; i++) {
    const char = inner[i];
    if (quote) {
      if (char === quote && (quote === "'" || !isEscaped(inner, i))) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "{" || char === "[") {
      depth++;
    } else if (char === "}" || char === "]") {
      depth--;
    } else if (char === "," && depth === 0) {
      addKey(inner.slice(start, i));
      start = i + 1;
    }
  }
  addKey(inner.slice(start));
  return keys;
}

function parseFlowMappingCrons(value: string): string[] {
  const splitEntries = (container: string): string[] => {
    const inner = container.slice(1, -1);
    const entries: string[] = [];
    let start = 0;
    let depth = 0;
    let quote: string | null = null;

    for (let i = 0; i < inner.length; i++) {
      const char = inner[i];
      if (quote) {
        if (char === quote && (quote === "'" || !isEscaped(inner, i))) quote = null;
        continue;
      }
      if (char === "'" || char === '"') quote = char;
      else if (char === "{" || char === "[") depth++;
      else if (char === "}" || char === "]") depth--;
      else if (char === "," && depth === 0) {
        entries.push(inner.slice(start, i));
        start = i + 1;
      }
    }
    entries.push(inner.slice(start));
    return entries;
  };

  for (const entry of splitEntries(value)) {
    const schedule = /^(?:["']?schedule["']?)\s*:\s*(\[.*\])$/is.exec(entry.trim());
    if (!schedule) continue;

    return splitEntries(schedule[1]).flatMap((item) => {
      const properties = item.trim().startsWith("{") ? splitEntries(item.trim()) : [item];
      const cron = properties
        .map((property) => /^(?:["']?cron["']?)\s*:\s*(?:"([^"]*)"|'([^']*)'|([^,}]+))/i.exec(property.trim()))
        .find(Boolean);
      return cron ? [(cron[1] ?? cron[2] ?? cron[3] ?? "").trim()].filter(Boolean) : [];
    });
  }
  return [];
}

function flowSequenceBalance(value: string): number {
  let balance = 0;
  let quote: string | null = null;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quote) {
      if (char === quote && (quote === "'" || !isEscaped(value, i))) quote = null;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === "[") balance++;
    else if (char === "]") balance--;
  }
  return balance;
}

function parseFlowSequenceNames(value: string): string[] {
  return value
    .slice(1, -1)
    .split(",")
    .map((part) => part.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

/**
 * Parse the top-level `on:` block.
 *
 * Handles the three forms GitHub accepts: a scalar (`on: push`), a flow
 * sequence (`on: [push, pull_request]`), and a block mapping with nested keys.
 */
// Decode block scalars used as workflow event names or cron expressions.
function readTriggerBlockScalar(
  lines: string[], header: number, parentIndent: number, marker: string
): { value: string; lastLine: number } | null {
  if (!/^[|>](?:[1-9][+-]?|[+-][1-9]?)?$/.test(marker)) return null;
  const explicit = marker.match(/[1-9]/);
  const indentOf = (line: string): number => line.match(/^ */)?.[0].length ?? 0;
  let first = header + 1;
  while (first < lines.length && !lines[first].trim()) first++;
  if (first >= lines.length || indentOf(lines[first]) <= parentIndent) {
    return { value: "", lastLine: header };
  }
  const scalarIndent = explicit ? parentIndent + Number(explicit[0]) : indentOf(lines[first]);
  if (indentOf(lines[first]) < scalarIndent) return { value: "", lastLine: header };
  let end = header + 1;
  const values: string[] = [];
  for (; end < lines.length; end++) {
    const line = lines[end].replace(/\r$/, "");
    // split("\n") appends a final sentinel, not another physical blank line.
    if (end === lines.length - 1 && line === "") break;
    if (line.trim() && indentOf(line) < scalarIndent) break;
    values.push(line.slice(scalarIndent));
  }
  let last = values.length - 1;
  while (last >= 0 && values[last] === "") last--;
  let value = "";
  if (marker.startsWith("|")) {
    value = values.slice(0, last + 1).join("\n");
  } else {
    // Fold adjacent ordinary text lines. Blank lines and lines that are
    // more indented retain their YAML-defined line breaks.
    let i = 0;
    while (i <= last) {
      const current = values[i];
      value += current;
      if (i === last) break;
      if (current === "") {
        value += "\n";
        i++;
        continue;
      }
      let next = i + 1;
      while (next <= last && values[next] === "") next++;
      if (/^\s/.test(current) || /^\s/.test(values[next])) {
        value += "\n".repeat(next - i);
      } else if (next === i + 1) {
        value += " ";
      } else {
        value += "\n".repeat(next - i - 1);
      }
      i = next;
    }
  }
  // Strip, clip or keep the trailing physical line breaks of the scalar.
  if (marker.includes("+")) value += "\n".repeat(values.length - last - 1 + (last >= 0 ? 1 : 0));
  else if (!marker.includes("-") && last >= 0) value += "\n";
  return { value, lastLine: end - 1 };
}


export function parseTriggers(content: string): WorkflowTriggers {
  const lines = content.replace(/^\uFEFF/, "").split("\n");
  const names: string[] = [];
  const crons: string[] = [];

  let inOnBlock = false;
  let onIndent = 0;
  // Indent of the first trigger key inside the on: block. Local, so parsing one
  // workflow cannot affect the next.
  let triggerIndent: number | null = null;
  let scheduleIndent: number | null = null;
  let scheduleFlowSequence = "";
  let scheduleFlowSequenceDepth = 0;
  let scheduleFlowMapping = "";
  let scheduleFlowMappingDepth = 0;
  let flowMapping = "";
  let flowMappingDepth = 0;
  let flowSequence = "";
  let flowSequenceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const indentation = raw.match(/^\s*/)?.[0] ?? "";
    const line = indentation + stripInlineComment(
      raw.slice(indentation.length),
      flowMapping ? flowQuoteState(flowMapping) : null
    );
    if (!line.trim() || (!flowMapping && line.trim().startsWith("#"))) continue;

    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (!inOnBlock) {
      // `on:` at column 0. Quoted forms appear because YAML 1.1 reads a bare
      // `on` as boolean true, so some workflows write "on" or 'on'.
      const m = /^(?:on|"on"|'on')\s*:\s*(.*)$/.exec(trimmed);
      if (!m || indent !== 0) continue;

      inOnBlock = true;
      onIndent = indent;
      const inline = m[1].trim();
      const eventScalar = readTriggerBlockScalar(lines, i, indent, inline);
      if (eventScalar) {
        if (eventScalar.value) names.push(eventScalar.value);
        i = eventScalar.lastLine;
        inOnBlock = false;
        continue;
      }

      if (inline.startsWith("[")) {
        if (inline.endsWith("]")) {
          for (const name of parseFlowSequenceNames(inline)) {
            if (name && !names.includes(name)) names.push(name);
          }
          inOnBlock = false;
        } else {
          flowSequence = inline;
          flowSequenceDepth = flowSequenceBalance(inline);
        }
      } else if (inline.startsWith("{") && inline.endsWith("}")) {
        for (const name of parseFlowMappingKeys(inline)) {
          if (!names.includes(name)) names.push(name);
        }
        crons.push(...parseFlowMappingCrons(inline));
        inOnBlock = false;
      } else if (inline.startsWith("{")) {
        flowMapping = inline;
        flowMappingDepth = flowBraceBalance(inline);
        if (flowMappingDepth <= 0) {
          names.push(...parseFlowMappingKeys(flowMapping));
          flowMapping = "";
          inOnBlock = false;
        }
      } else if (inline && !/^(?:null|~)$/i.test(inline)) {
        const name = inline.replace(/^['"]|['"]$/g, "");
        if (name) names.push(name);
        inOnBlock = false;
      } else if (inline) {
        inOnBlock = false;
      }
      continue;
    }

    if (flowMapping) {
      flowMapping += ` ${trimmed}`;
      flowMappingDepth = flowBraceBalance(flowMapping);
      if (flowMappingDepth <= 0) {
        for (const name of parseFlowMappingKeys(flowMapping)) {
          if (!names.includes(name)) names.push(name);
        }
        crons.push(...parseFlowMappingCrons(flowMapping));
        flowMapping = "";
        inOnBlock = false;
      }
      continue;
    }

    if (flowSequence) {
      flowSequence += ` ${trimmed}`;
      flowSequenceDepth += flowSequenceBalance(trimmed);
      if (flowSequenceDepth <= 0) {
        for (const name of parseFlowSequenceNames(flowSequence)) {
          if (!names.includes(name)) names.push(name);
        }
        flowSequence = "";
        inOnBlock = false;
      }
      continue;
    }

    if (scheduleFlowSequence) {
      scheduleFlowSequence += ` ${trimmed}`;
      scheduleFlowSequenceDepth += flowSequenceBalance(trimmed);
      if (scheduleFlowSequenceDepth <= 0) {
        crons.push(...parseFlowMappingCrons(`{ schedule: ${scheduleFlowSequence} }`));
        scheduleFlowSequence = "";
      }
      continue;
    }

    if (scheduleFlowMapping) {
      scheduleFlowMapping += ` ${trimmed}`;
      scheduleFlowMappingDepth = flowBraceBalance(scheduleFlowMapping);
      if (scheduleFlowMappingDepth <= 0) {
        crons.push(...parseFlowMappingCrons(`{ schedule: [${scheduleFlowMapping}] }`));
        scheduleFlowMapping = "";
      }
      continue;
    }

    const cron = /^-\s*(?:cron|"cron"|'cron')\s*:\s*(.+)$/.exec(trimmed);
    if (cron && scheduleIndent !== null && indent >= scheduleIndent) {
      const mapIndent = indent + (trimmed.match(/^-\s*/)?.[0].length ?? 2);
      const scalar = readTriggerBlockScalar(lines, i, mapIndent, cron[1].trim());
      if (scalar) {
        if (scalar.value) crons.push(scalar.value);
        i = scalar.lastLine;
      } else {
        crons.push(cron[1].trim().replace(/^['"]|['"]$/g, ""));
      }
      continue;
    }

    const flowCron = /^-\s*(\{.*\})$/.exec(trimmed);
    if (flowCron && scheduleIndent !== null && indent >= scheduleIndent) {
      crons.push(...parseFlowMappingCrons(`{ schedule: [${flowCron[1]}] }`));
      continue;
    }

    const multilineFlowCron = /^-\s*(\{.*)$/.exec(trimmed);
    if (multilineFlowCron && scheduleIndent !== null && indent >= scheduleIndent) {
      scheduleFlowMapping = multilineFlowCron[1];
      scheduleFlowMappingDepth = flowBraceBalance(scheduleFlowMapping);
      continue;
    }

    // Block sequences are also valid YAML for `on`, for example:
    //
    //   on:
    //     - push
    //     - workflow_dispatch
    const sequenceItem = /^-\s*(?:"([a-z_]+)"|'([a-z_]+)'|([a-z_]+))\s*$/.exec(trimmed);
    if (
      sequenceItem &&
      indent >= onIndent &&
      (triggerIndent === null || indent === triggerIndent)
    ) {
      if (triggerIndent === null) triggerIndent = indent;
      const triggerName = sequenceItem[1] ?? sequenceItem[2] ?? sequenceItem[3];
      if (triggerName && !names.includes(triggerName)) names.push(triggerName);
      continue;
    }

    // Inside the on: block until a line returns to its indent level or less.
    if (indent <= onIndent) break;

    // A trigger name is a key at the first level inside on:. Nested keys such
    // as branches: or paths: sit deeper and must not be read as triggers.
    const key = /^(?:"([a-z_]+)"|'([a-z_]+)'|([a-z_]+))\s*:\s*(.*)$/.exec(trimmed);
    if (key) {
      const triggerName = key[1] ?? key[2] ?? key[3];
      if (triggerIndent === null) triggerIndent = indent;
      if (indent === triggerIndent) {
        scheduleIndent = triggerName === "schedule" ? indent : null;
        if (!names.includes(triggerName)) names.push(triggerName);
        if (triggerName === "schedule" && key[4].trim().startsWith("[")) {
          const scheduleValue = key[4].trim();
          if (scheduleValue.endsWith("]")) {
            crons.push(...parseFlowMappingCrons(`{ schedule: ${scheduleValue} }`));
          } else {
            scheduleFlowSequence = scheduleValue;
            scheduleFlowSequenceDepth = flowSequenceBalance(scheduleValue);
          }
        }
      }
    }
  }

  const hasPushLike = names.some((n) => PUSH_LIKE.has(n));
  const scheduled = crons.length > 0;
  const manualOnly =
    !hasPushLike &&
    !scheduled &&
    names.length > 0 &&
    names.every((n) => UNPREDICTABLE.has(n));

  return { crons, hasPushLike, manualOnly, names };
}

/** Expand one cron field into the set of values it matches. */
function expandField(field: string, min: number, max: number): number[] {
  const out = new Set<number>();
  const parts = field.split(",");
  if (parts.some((part) => part === "")) return [];

  const namedValues =
    min === 0 && max === 7
      ? new Map([
          ["SUN", 0], ["MON", 1], ["TUE", 2], ["WED", 3],
          ["THU", 4], ["FRI", 5], ["SAT", 6],
        ])
      : min === 1 && max === 12
        ? new Map([
            ["JAN", 1], ["FEB", 2], ["MAR", 3], ["APR", 4],
            ["MAY", 5], ["JUN", 6], ["JUL", 7], ["AUG", 8],
            ["SEP", 9], ["OCT", 10], ["NOV", 11], ["DEC", 12],
          ])
        : null;

  const parseValue = (value: string): number | null => {
    if (/^\d+$/.test(value)) return parseInt(value, 10);
    return namedValues?.get(value.toUpperCase()) ?? null;
  };

  for (const part of parts) {
    const step = /^(.+)\/(\d+)$/.exec(part);
    const body = step ? step[1] : part;
    const stride = step ? parseInt(step[2], 10) : 1;
    if (stride <= 0) return [];

    let lo = min;
    let hi = max;
    if (body !== "*") {
      const range = /^([A-Za-z0-9]+)-([A-Za-z0-9]+)$/.exec(body);
      if (range) {
        lo = parseValue(range[1]) ?? -1;
        hi = parseValue(range[2]) ?? -1;
        // Cron permits Sunday as either 0 or 7. When weekday names are used,
        // a range ending in SUN must use 7 so ranges such as MON-SUN remain
        // ascending instead of being rejected as 1-0.
        if (min === 0 && max === 7 && range[2].toUpperCase() === "SUN" && lo > hi) {
          hi = 7;
        }
        if (lo < min || hi > max || lo > hi) return [];
      } else if (/^[A-Za-z0-9]+$/.test(body)) {
        lo = parseValue(body) ?? -1;
        hi = step ? max : lo;
        if (lo < min || lo > max) return [];
      } else {
        return [];
      }
    }
    for (let v = lo; v <= hi; v += stride) {
      if (v >= min && v <= max) out.add(v);
    }
  }
  return [...out];
}

/** Expand a cron day-of-week field, where 0 and 7 both mean Sunday. */
function expandDayOfWeek(field: string): number[] {
  return [...new Set(expandField(field, 0, 7).map((day) => (day === 7 ? 0 : day)))];
}

const DAYS_PER_MONTH = 30.44;
const DAYS_PER_YEAR = 365.2425;

function dayMonthOccurrencesPerYear(dom: string, month: string): number {
  const days = new Set(expandField(dom, 1, 31));
  const months = new Set(expandField(month, 1, 12));
  let occurrences = 0;

  // A fixed average makes leap-day schedules inaccurate. Count the same
  // Gregorian 400-year cycle used by the day-of-week path instead.
  for (let year = 2000; year < 2400; year++) {
    for (let monthNumber = 1; monthNumber <= 12; monthNumber++) {
      if (!months.has(monthNumber)) continue;
      const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
      for (const day of days) {
        if (day <= daysInMonth) occurrences++;
      }
    }
  }
  return occurrences / 146097;
}

function monthOccurrencesPerDay(month: string): number {
  const averageDaysInMonth = [
    31, 28.2425, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31,
  ];
  const months = expandField(month, 1, 12);
  return months.reduce(
    (total, selectedMonth) => total + averageDaysInMonth[selectedMonth - 1],
    0
  ) / DAYS_PER_YEAR;
}

function dayMonthWeekdayOccurrencesPerDay(
  dom: string,
  month: string,
  dow: string
): number {
  const days = new Set(expandField(dom, 1, 31));
  const months = new Set(expandField(month, 1, 12));
  const weekdays = new Set(expandDayOfWeek(dow));
  let occurrences = 0;

  // The Gregorian calendar repeats every 400 years. Counting the union here
  // preserves cron's OR semantics for restricted day-of-month and weekday
  // fields, including their overlap on dates such as a Monday the 1st.
  for (let year = 2000; year < 2400; year++) {
    for (let monthNumber = 1; monthNumber <= 12; monthNumber++) {
      if (!months.has(monthNumber)) continue;
      const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
      for (let day = 1; day <= daysInMonth; day++) {
        const weekday = new Date(Date.UTC(year, monthNumber - 1, day)).getUTCDay();
        if (days.has(day) || weekdays.has(weekday)) occurrences++;
      }
    }
  }
  return occurrences / 146097;
}

function monthWeekdayOccurrencesPerDay(month: string, dow: string): number {
  const months = new Set(expandField(month, 1, 12));
  const weekdays = new Set(expandDayOfWeek(dow));
  let occurrences = 0;

  for (let year = 2000; year < 2400; year++) {
    for (let monthNumber = 1; monthNumber <= 12; monthNumber++) {
      if (!months.has(monthNumber)) continue;
      const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
      for (let day = 1; day <= daysInMonth; day++) {
        const weekday = new Date(Date.UTC(year, monthNumber - 1, day)).getUTCDay();
        if (weekdays.has(weekday)) occurrences++;
      }
    }
  }
  return occurrences / 146097;
}

/**
 * Approximate how many times a cron expression fires per day.
 *
 * Exact for the common shapes: hourly, daily, weekly, monthly and every-N
 * minutes. When both day-of-month and day-of-week are restricted, their cron
 * union is counted across the Gregorian 400-year cycle.
 */
export function cronRunsPerDay(expr: string): number {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return 0;

  const [minute, hour, dom, month, dow] = fields;

  const minutes = expandField(minute, 0, 59).length;
  const hours = expandField(hour, 0, 23).length;
  if (minutes === 0 || hours === 0) return 0;

  // A unit step over the wildcard selects the same values as `*` and must
  // retain its wildcard meaning for cron's day-of-month/day-of-week rules.
  const domWildcard = /^\*(?:\/0*1)?$/.test(dom.trim());
  const domRestricted = !domWildcard;
  const domValues = expandField(dom, 1, 31);
  const dowWildcard = /^\*(?:\/0*1)?$/.test(dow.trim());
  const dowRestricted = !dowWildcard;
  const dowValues = expandDayOfWeek(dow);
  const monthRestricted = month.trim() !== "*";
  const monthValues = expandField(month, 1, 12);

  if (
    (domRestricted && domValues.length === 0) ||
    (dowRestricted && dowValues.length === 0) ||
    (monthRestricted && monthValues.length === 0)
  ) {
    return 0;
  }

  let dayFactor: number;
  if (!domRestricted && !dowRestricted) {
    if (monthRestricted) {
      return minutes * hours * monthOccurrencesPerDay(month);
    }
    dayFactor = 1;
  } else if (domRestricted && !dowRestricted) {
    dayFactor = domValues.length / DAYS_PER_MONTH;
  } else if (!domRestricted && dowRestricted) {
    if (monthRestricted) {
      return minutes * hours * monthWeekdayOccurrencesPerDay(month, dow);
    }
    dayFactor = dowValues.length / 7;
  } else {
    return minutes * hours * dayMonthWeekdayOccurrencesPerDay(dom, month, dow);
  }

  const monthFactor =
    monthRestricted ? monthValues.length / 12 : 1;

  // A restricted day-of-month and month must be counted as pairs when
  // day-of-week is unrestricted. For example, February 31 never fires, and
  // February 30, April 30 fires only once rather than twice per year.
  if (domRestricted && !dowRestricted) {
    dayFactor = dayMonthOccurrencesPerYear(dom, month);
    return minutes * hours * dayFactor;
  }

  return minutes * hours * dayFactor * monthFactor;
}

export interface FrequencyEstimate {
  runsPerDay: number;
  /** Short description of where the number came from, for the report. */
  basis: string;
}

/**
 * Runs per day for a whole workflow, combining every trigger it declares.
 *
 * `pushesPerDay` is only applied to push-like triggers, which is what the flag
 * was always meant to describe.
 */
export function estimateRunsPerDay(
  triggers: WorkflowTriggers,
  pushesPerDay: number
): FrequencyEstimate {
  const parts: string[] = [];
  let total = 0;
  const validPushesPerDay = Number.isSafeInteger(pushesPerDay)
    ? Math.max(0, pushesPerDay)
    : 0;

  if (triggers.hasPushLike) {
    total = validPushesPerDay;
    parts.push(`${validPushesPerDay}/day from push`);
  }

  if (triggers.crons.length > 0) {
    const scheduled = triggers.crons.reduce(
      (sum, c) => sum + cronRunsPerDay(c),
      0
    );
    // Keep the exported frequency a safe integer when a valid maximum push
    // rate is combined with a schedule. Saturating here avoids silently
    // returning an imprecise number from otherwise validated input.
    total = Math.min(Number.MAX_SAFE_INTEGER, total + scheduled);
    parts.push(`${formatRate(scheduled)} from schedule`);
  }

  if (total === 0) {
    // Manual or unpredictable triggers only. Reporting a per-run cost is
    // honest here; inventing a frequency is not.
    return {
      runsPerDay: 0,
      basis: triggers.manualOnly ? "manual trigger only" : "no known cadence",
    };
  }

  return { runsPerDay: total, basis: parts.join(" + ") };
}

function formatRate(perDay: number): string {
  if (perDay >= 1) return `${Math.round(perDay * 10) / 10}/day`;
  const perWeek = perDay * 7;
  if (perWeek >= 1) return `${Math.round(perWeek * 10) / 10}/week`;
  const perMonth = perDay * DAYS_PER_MONTH;
  if (perMonth >= 1) return `${Math.round(perMonth * 10) / 10}/month`;
  return `${Math.round(perDay * DAYS_PER_YEAR * 10) / 10}/year`;
}
