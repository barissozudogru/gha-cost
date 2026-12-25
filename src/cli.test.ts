import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/;

function runCliWithTty(
  cwd: string,
  isTTY: boolean,
  envOverrides: Record<string, string | undefined>
): { status: number | null; stdout: string; stderr: string } {
  const cliUrl = pathToFileURL(join(process.cwd(), "dist", "cli.js")).href;
  const loaderScript = [
    `Object.defineProperty(process.stdout, "isTTY", { value: ${isTTY}, configurable: true });`,
    `process.argv = [process.execPath, ${JSON.stringify(cliUrl)}];`,
    `await import(${JSON.stringify(cliUrl)});`,
  ].join(" ");

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NO_COLOR;
  delete env.TERM;
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }

  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", loaderScript],
    { cwd, encoding: "utf-8", env }
  );

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function withTempWorkflow(fn: (dir: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "gha-cost-cli-color-"));
  const workflowDirectory = join(directory, ".github", "workflows");
  mkdirSync(workflowDirectory, { recursive: true });
  writeFileSync(
    join(workflowDirectory, "ci.yml"),
    [
      "name: CI",
      "on: push",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: echo hello",
    ].join("\n"),
    "utf-8"
  );

  try {
    fn(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("CLI ANSI color output", () => {
  it("emits ANSI escape codes on a color-capable TTY", () => {
    withTempWorkflow((dir) => {
      const result = runCliWithTty(dir, true, { TERM: "xterm-256color" });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, ANSI_ESCAPE_RE);
    });
  });

  it("omits ANSI escape codes when stdout is not a TTY", () => {
    withTempWorkflow((dir) => {
      const result = runCliWithTty(dir, false, { TERM: "xterm-256color" });
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, ANSI_ESCAPE_RE);
    });
  });

  it("omits ANSI escape codes on a TTY when NO_COLOR is non-empty", () => {
    withTempWorkflow((dir) => {
      const result = runCliWithTty(dir, true, { NO_COLOR: "1", TERM: "xterm-256color" });
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, ANSI_ESCAPE_RE);
    });
  });

  it("emits ANSI escape codes on a TTY when NO_COLOR is empty", () => {
    withTempWorkflow((dir) => {
      const result = runCliWithTty(dir, true, { NO_COLOR: "", TERM: "xterm-256color" });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, ANSI_ESCAPE_RE);
    });
  });

  for (const term of ["dumb", "DUMB"]) {
    it(`omits ANSI escape codes on a TTY when TERM=${term}`, () => {
      withTempWorkflow((dir) => {
        const result = runCliWithTty(dir, true, { TERM: term });
        assert.equal(result.status, 0, result.stderr);
        assert.doesNotMatch(result.stdout, ANSI_ESCAPE_RE);
      });
    });
  }
});
