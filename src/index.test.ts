import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  estimateWorkflow,
  COST_RATES,
  estimateStepDurationForTest,
  detectsCachingForTest,
  computeMatrixCombinationsForTest,
  formatDuration,
} from "./index.js";
import { writeFileSync, unlinkSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

describe("COST_RATES", () => {
  it("defaults unknown runner rate to 0", () => {
    assert.equal(COST_RATES.unknown, 0);
  });
});

describe("formatDuration", () => {
  it("does not render invalid durations as negative or non-finite text", () => {
    assert.equal(formatDuration(-1), "0s");
    assert.equal(formatDuration(Number.NaN), "0s");
    assert.equal(formatDuration(Number.POSITIVE_INFINITY), "0s");
  });
});

describe("step duration heuristics", () => {
  it("does not classify shell text as an Azure action", () => {
    assert.deepEqual(
      estimateStepDurationForTest("shell scan", undefined, "echo azure/login"),
      { low: 0, high: 60 }
    );
  });

  it("does not classify a foreign action owner as an Azure action", () => {
    assert.deepEqual(
      estimateStepDurationForTest("foreign action", "evil-azure/fake@v1", undefined),
      { low: 0, high: 60 }
    );
  });
});

describe("CLI push frequency", () => {
  it("auto-discovers workflow files with uppercase YAML extensions", () => {
    const directory = mkdtempSync(join(tmpdir(), "gha-cost-uppercase-extension-"));
    const workflowDirectory = join(directory, ".github", "workflows");
    mkdirSync(workflowDirectory, { recursive: true });
    writeFileSync(
      join(workflowDirectory, "CI.YML"),
      [
        "name: Uppercase extension",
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
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "dist", "cli.js"), "--json"],
        { cwd: directory, encoding: "utf-8" }
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout)[0]?.file, "CI.YML");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a missing --pushes value instead of consuming the next flag", () => {
    const result = spawnSync(
      process.execPath,
      [join(process.cwd(), "dist", "cli.js"), "--file", "README.md", "--pushes", "--json"],
      { encoding: "utf-8" }
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /--pushes requires a number/);
    assert.equal(result.stdout, "");
  });

  it("rejects an unknown option instead of consuming it as --pushes", () => {
    const result = spawnSync(
      process.execPath,
      [join(process.cwd(), "dist", "cli.js"), "--file", "README.md", "--pushes", "--unknown-option"],
      { encoding: "utf-8" }
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /--pushes requires a number/);
    assert.equal(result.stdout, "");
  });

  it("rejects a missing --file path instead of treating the next flag as a filename", () => {
    const result = spawnSync(
      process.execPath,
      [join(process.cwd(), "dist", "cli.js"), "--file", "--json"],
      { encoding: "utf-8" }
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /--file requires a path/);
    assert.equal(result.stdout, "");
  });

  it("rejects an unknown option instead of silently ignoring it", () => {
    const result = spawnSync(
      process.execPath,
      [join(process.cwd(), "dist", "cli.js"), "--file", "README.md", "--unknown-option", "--json"],
      { encoding: "utf-8" }
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown option: --unknown-option/);
    assert.equal(result.stdout, "");
  });

  for (const [label, args] of [
    ["a second positional path", ["--file", "README.md", "CONTRIBUTING.md"]],
    ["a repeated --file option", ["--file", "README.md", "--file", "CONTRIBUTING.md"]],
    ["a repeated -f option", ["-f", "README.md", "-f", "CONTRIBUTING.md"]],
    ["two positional paths", ["README.md", "CONTRIBUTING.md"]],
  ] as const) {
    it(`rejects ${label} instead of silently discarding one`, () => {
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "dist", "cli.js"), ...args],
        { encoding: "utf-8" }
      );

      assert.equal(result.status, 1);
      assert.match(result.stderr, /Only one workflow file may be specified/);
      assert.equal(result.stdout, "");
    });
  }

  for (const option of ["--json", "--unknown-option", "--"]) {
    it(`rejects a missing --self-hosted-rate before ${option}`, () => {
      const result = spawnSync(
        process.execPath,
        [
          join(process.cwd(), "dist", "cli.js"),
          "--file",
          "README.md",
          "--self-hosted-rate",
          option,
        ],
        { encoding: "utf-8" }
      );

      assert.equal(result.status, 1);
      assert.match(result.stderr, /--self-hosted-rate requires a number/);
      assert.equal(result.stdout, "");
    });
  }

  it("honors an explicit zero push rate", () => {
    const tmpFile = join(tmpdir(), `test-workflow-zero-pushes-${Date.now()}.yml`);
    const yaml = `
name: Zero Pushes Test
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "dist", "cli.js"), "--file", tmpFile, "--pushes", "0", "--json"],
        { encoding: "utf-8" }
      );
      assert.equal(result.status, 0, result.stderr);
      const estimates = JSON.parse(result.stdout) as Array<{ runsPerDay: number }>;
      assert.equal(estimates[0]?.runsPerDay, 0);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("honors signed zero as an explicit zero push rate", () => {
    const tmpFile = join(tmpdir(), `test-workflow-signed-zero-pushes-${Date.now()}.yml`);
    const yaml = `
name: Signed Zero Pushes Test
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "dist", "cli.js"), "--file", tmpFile, "--pushes", "-0", "--json"],
        { encoding: "utf-8" }
      );
      assert.equal(result.status, 0, result.stderr);
      const estimates = JSON.parse(result.stdout) as Array<{ runsPerDay: number }>;
      assert.equal(estimates[0]?.runsPerDay, 0);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("accepts a plus-prefixed integer push rate", () => {
    const tmpFile = join(tmpdir(), `test-workflow-plus-pushes-${Date.now()}.yml`);
    const yaml = `
name: Plus Pushes Test
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "dist", "cli.js"), "--file", tmpFile, "--pushes", "+11", "--json"],
        { encoding: "utf-8" }
      );
      assert.equal(result.status, 0, result.stderr);
      const estimates = JSON.parse(result.stdout) as Array<{ runsPerDay: number }>;
      assert.equal(estimates[0]?.runsPerDay, 11);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("accepts exponent notation for an integer push rate", () => {
    const tmpFile = join(tmpdir(), `test-workflow-exponent-pushes-${Date.now()}.yml`);
    const yaml = `
name: Exponent Pushes Test
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "dist", "cli.js"), "--file", tmpFile, "--pushes", "1e2", "--json"],
        { encoding: "utf-8" }
      );
      assert.equal(result.status, 0, result.stderr);
      const estimates = JSON.parse(result.stdout) as Array<{ runsPerDay: number }>;
      assert.equal(estimates[0]?.runsPerDay, 100);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("ignores non-canonical negative zero and decimal push rates", () => {
    const tmpFile = join(tmpdir(), `test-workflow-non-integer-pushes-${Date.now()}.yml`);
    const yaml = `
name: Non-Integer Pushes Test
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      for (const raw of ["-00", "-0.0", "-0e2", "1.5"]) {
        const result = spawnSync(
          process.execPath,
          [join(process.cwd(), "dist", "cli.js"), "--file", tmpFile, "--pushes", raw, "--json"],
          { encoding: "utf-8" }
        );
        assert.equal(result.status, 0, `${raw}: ${result.stderr}`);
        const estimates = JSON.parse(result.stdout) as Array<{ runsPerDay: number }>;
        assert.equal(estimates[0]?.runsPerDay, 10, raw);
      }
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("ignores a push rate with trailing non-numeric input", () => {
    const tmpFile = join(tmpdir(), `test-workflow-invalid-pushes-${Date.now()}.yml`);
    const yaml = `
name: Invalid Pushes Test
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "dist", "cli.js"), "--file", tmpFile, "--pushes", "20oops", "--json"],
        { encoding: "utf-8" }
      );
      assert.equal(result.status, 0, result.stderr);
      const estimates = JSON.parse(result.stdout) as Array<{ runsPerDay: number }>;
      assert.equal(estimates[0]?.runsPerDay, 10);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("ignores a negative push rate instead of reporting it as missing", () => {
    const tmpFile = join(tmpdir(), `test-workflow-negative-pushes-${Date.now()}.yml`);
    const yaml = `
name: Negative Pushes Test
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "dist", "cli.js"), "--file", tmpFile, "--pushes", "-1", "--json"],
        { encoding: "utf-8" }
      );
      assert.equal(result.status, 0, result.stderr);
      const estimates = JSON.parse(result.stdout) as Array<{ runsPerDay: number }>;
      assert.equal(estimates[0]?.runsPerDay, 10);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("ignores a push rate that overflows Number", () => {
    const tmpFile = join(tmpdir(), `test-workflow-overflow-pushes-${Date.now()}.yml`);
    const yaml = `
name: Overflow Pushes Test
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const result = spawnSync(
        process.execPath,
        [
          join(process.cwd(), "dist", "cli.js"),
          "--file",
          tmpFile,
          "--pushes",
          "9".repeat(400),
          "--json",
        ],
        { encoding: "utf-8" }
      );
      assert.equal(result.status, 0, result.stderr);
      const estimates = JSON.parse(result.stdout) as Array<{ runsPerDay: number }>;
      assert.equal(estimates[0]?.runsPerDay, 10);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("ignores a push rate that exceeds safe integer precision", () => {
    const tmpFile = join(tmpdir(), `test-workflow-unsafe-pushes-${Date.now()}.yml`);
    const yaml = `
name: Unsafe Pushes Test
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const result = spawnSync(
        process.execPath,
        [
          join(process.cwd(), "dist", "cli.js"),
          "--file",
          tmpFile,
          "--pushes",
          "9007199254740993",
          "--json",
        ],
        { encoding: "utf-8" }
      );
      assert.equal(result.status, 0, result.stderr);
      const estimates = JSON.parse(result.stdout) as Array<{ runsPerDay: number }>;
      assert.equal(estimates[0]?.runsPerDay, 10);
    } finally {
      unlinkSync(tmpFile);
    }
  });
});

describe("workflow dependency hints", () => {
  it("does not suggest a dependency cache when split cache actions are present", () => {
    for (const action of ["restore", "save"]) {
      const tmpFile = join(tmpdir(), `test-workflow-split-cache-${action}-${Date.now()}.yml`);
      const yaml = `
name: Split Cache Hint Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/cache/${action}@v4
      - run: npm ci
`;
      writeFileSync(tmpFile, yaml, "utf-8");

      try {
        const estimate = estimateWorkflow(tmpFile, 1);
        assert.deepEqual(estimate.hints, []);
      } finally {
        unlinkSync(tmpFile);
      }
    }
  });

  it("does not suggest a dependency cache for yarn command prefixes", () => {
    const tmpFile = join(tmpdir(), `test-workflow-yarn-prefix-${Date.now()}.yml`);
    const yaml = `
name: Yarn Command Prefix Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        run: yarn install-package
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.deepEqual(estimate.hints, []);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("does not suggest a dependency cache for pnpm command prefixes", () => {
    const tmpFile = join(tmpdir(), `test-workflow-pnpm-prefix-${Date.now()}.yml`);
    const yaml = `
name: Pnpm Command Prefix Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Check
        run: pnpm install-package
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.deepEqual(estimate.hints, []);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("does not suggest a dependency cache when install tokens cross literal lines", () => {
    for (const [tool, install] of [["npm", "ci"], ["yarn", "install"], ["pnpm", "install"]]) {
      const tmpFile = join(tmpdir(), `test-workflow-cross-line-${tool}-${Date.now()}-${Math.random()}.yml`);
      const yaml = `
name: Cross Line ${tool} Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: |
          ${tool}
          ${install}
`;
      writeFileSync(tmpFile, yaml, "utf-8");

      try {
        const estimate = estimateWorkflow(tmpFile, 1);
        assert.equal(estimate.jobs[0]?.steps[0]?.run, `${tool}\n${install}`);
        assert.deepEqual(estimate.hints, []);
      } finally {
        unlinkSync(tmpFile);
      }
    }
  });

  it("does not treat similarly named actions as setup-node", () => {
    const tmpFile = join(tmpdir(), `test-workflow-setup-node-prefix-${Date.now()}.yml`);
    const yaml = `
name: Setup Node Prefix Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Install
        run: npm ci
      - uses: acme/setup-node-fork@v1
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.deepEqual(estimate.hints, [
        'Job "build": Add actions/cache or use setup-node\'s built-in cache to speed up dependency installs.',
      ]);
    } finally {
      unlinkSync(tmpFile);
    }
  });
});

describe("estimateWorkflow self-hosted rate handling", () => {
  it("defaults self-hosted runners to 0 cost when selfHostedRate is omitted", () => {
    const tmpFile = join(tmpdir(), `test-workflow-${Date.now()}.yml`);
    const yaml = `
name: Self Hosted Test
jobs:
  build:
    runs-on: self-hosted
    steps:
      - name: Build
        run: echo "hello"
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0].runner, "unknown");
      assert.equal(estimate.jobs[0].estimatedCostUsd, 0);
      assert.equal(estimate.totalEstimatedCostPerRun, 0);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("applies custom selfHostedRate when provided", () => {
    const tmpFile = join(tmpdir(), `test-workflow-custom-${Date.now()}.yml`);
    const yaml = `
name: Self Hosted Custom Test
jobs:
  build:
    runs-on: self-hosted
    steps:
      - name: Build
        run: echo "hello"
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10, 0.005);
      assert.equal(estimate.jobs[0].runner, "unknown");
      // 60s -> 1 minute * 0.005 = 0.005
      assert.equal(estimate.jobs[0].estimatedCostUsd, 0.005);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("rejects non-finite self-hosted rates in the exported API", () => {
    const tmpFile = join(tmpdir(), `test-workflow-infinite-rate-${Date.now()}.yml`);
    const yaml = `
name: Infinite Rate Test
jobs:
  build:
    runs-on: self-hosted
    steps:
      - name: Build
        run: echo "hello"
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      for (const rate of [Infinity, Number.NaN]) {
        const estimate = estimateWorkflow(tmpFile, 10, rate);
        assert.equal(estimate.jobs[0]?.estimatedCostUsd, 0);
        assert.equal(estimate.totalEstimatedCostPerRun, 0);
      }
    } finally {
      unlinkSync(tmpFile);
    }
  });

  for (const raw of ["foo", "1e", "1.2.3", "0x", "   ", "0.005oops"]) {
    it(`rejects malformed self-hosted rate ${JSON.stringify(raw)}`, () => {
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "dist", "cli.js"), "--file", "README.md", "--self-hosted-rate", raw],
        { encoding: "utf-8" }
      );

      assert.equal(result.status, 1);
      assert.match(result.stderr, /--self-hosted-rate requires a finite number/);
      assert.equal(result.stdout, "");
    });
  }

  it("rejects a negative self-hosted rate", () => {
    const tmpFile = join(tmpdir(), `test-workflow-negative-rate-${Date.now()}.yml`);
    const yaml = `
name: Negative Self Hosted Rate Test
jobs:
  build:
    runs-on: self-hosted
    steps:
      - name: Build
        run: echo "hello"
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "dist", "cli.js"), "--file", tmpFile, "--self-hosted-rate", "-1", "--json"],
        { encoding: "utf-8" }
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /--self-hosted-rate must be non-negative/);
      assert.equal(result.stdout, "");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("rejects a non-finite self-hosted rate", () => {
    const result = spawnSync(
      process.execPath,
      [join(process.cwd(), "dist", "cli.js"), "--file", "README.md", "--self-hosted-rate", "Infinity"],
      { encoding: "utf-8" }
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /--self-hosted-rate requires a finite number/);
    assert.equal(result.stdout, "");
  });

  it("keeps finite costs when a valid rate would overflow arithmetic", () => {
    const tmpFile = join(tmpdir(), `test-workflow-self-hosted-overflow-${Date.now()}.yml`);
    writeFileSync(tmpFile, [
      "name: Overflow Rate",
      "on: push",
      "jobs:",
      "  build:",
      "    runs-on: self-hosted",
      "    steps:",
      "      - run: npm test",
    ].join("\n"), "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1, Number.MAX_VALUE);
      assert.equal(Number.isFinite(estimate.jobs[0]?.estimatedCostUsd), true);
      assert.equal(Number.isFinite(estimate.totalEstimatedCostPerRunHigh), true);
      assert.equal(Number.isFinite(estimate.totalEstimatedCostPerDay), true);
      assert.equal(Number.isFinite(estimate.totalEstimatedCostPerMonth), true);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("keeps CLI daily, monthly, and aggregate costs saturated", () => {
    const directory = mkdtempSync(join(tmpdir(), "gha-cost-cli-overflow-"));
    const workflowDirectory = join(directory, ".github", "workflows");
    mkdirSync(workflowDirectory, { recursive: true });
    const yaml = [
      "name: Overflow Rate",
      "on: push",
      "jobs:",
      "  build:",
      "    runs-on: self-hosted",
      "    steps:",
      "      - run: npm test",
    ].join("\n");
    writeFileSync(join(workflowDirectory, "one.yml"), yaml, "utf-8");
    writeFileSync(join(workflowDirectory, "two.yml"), yaml, "utf-8");

    try {
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "dist", "cli.js"), "--self-hosted-rate", String(Number.MAX_VALUE)],
        { cwd: directory, encoding: "utf-8" }
      );
      const saturated = "$1.7976931348623157e+308";
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.includes("$Infinity"), false);
      assert.equal(result.stdout.includes(`Cost per day           ${saturated} to ${saturated}`), true);
      assert.equal(result.stdout.includes(`Cost per month: ${saturated} to ${saturated}`), true);
      assert.equal(result.stdout.includes(`Cost per run:   ${saturated} to ${saturated}`), true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a self-hosted rate that overflows Number", () => {
    const result = spawnSync(
      process.execPath,
      [join(process.cwd(), "dist", "cli.js"), "--file", "README.md", "--self-hosted-rate", "1e309"],
      { encoding: "utf-8" }
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /--self-hosted-rate requires a finite number/);
    assert.equal(result.stdout, "");
  });

  it("detects self-hosted runner even if linux is in the label array", () => {
    const tmpFile = join(tmpdir(), `test-workflow-sh-linux-${Date.now()}.yml`);
    const yaml = `
name: Self Hosted Linux Test
jobs:
  build:
    runs-on: [self-hosted, linux, x64]
    steps:
      - name: Build
        run: echo "hello"
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0].runner, "unknown");
      assert.equal(estimate.jobs[0].estimatedCostUsd, 0);
    } finally {
      unlinkSync(tmpFile);
    }
  });
});

describe("summary cost bounds", () => {
  it("bills the macOS bound at the macOS rate, matching the job row", () => {
    const tmpFile = join(tmpdir(), `test-workflow-bounds-mac-${Date.now()}.yml`);
    const yaml = `
name: Mac Bounds Test
jobs:
  build:
    runs-on: macos-latest
    steps:
      - name: Do thing
        run: ./script.sh
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      // A generic step spans 0s to 60s. The high bound is one rounded minute
      // at $0.062, not 60/60 minutes at the ubuntu rate the summary once
      // applied to raw seconds.
      assert.equal(estimate.jobs[0].estimatedCostUsdHigh, 0.062);
      assert.equal(estimate.totalEstimatedCostPerRunLow, 0.062);
      assert.equal(estimate.totalEstimatedCostPerRunHigh, 0.062);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("bills a zero-second lower bound for the minimum job minute", () => {
    const tmpFile = join(tmpdir(), `test-workflow-minimum-minute-${Date.now()}.yml`);
    const yaml = `
name: Minimum Minute Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Do thing
        run: ./script.sh
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0].estimatedCostUsdLow, 0.006);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("rounds each job's bounds up to whole minutes on that job's runner rate", () => {
    const tmpFile = join(tmpdir(), `test-workflow-bounds-mixed-${Date.now()}.yml`);
    const yaml = `
name: Mixed Bounds Test
jobs:
  linux:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: npm ci
  windows:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@v4
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      // Checkout spans 1-25s and npm ci 15-120s, so the ubuntu job spans 16s
      // to 145s: one and three rounded minutes. The windows job spans 1-25s,
      // one rounded minute at the Windows rate. Summing the job rows has
      // to land inside the workflow bounds.
      const linux = estimate.jobs.find((j) => j.id === "linux");
      const windows = estimate.jobs.find((j) => j.id === "windows");
      assert.ok(linux && windows);
      assert.equal(linux.estimatedCostUsdLow, 1 * 0.006);
      assert.equal(linux.estimatedCostUsdHigh, 3 * 0.006);
      assert.equal(windows.estimatedCostUsdLow, 1 * 0.010);
      assert.equal(windows.estimatedCostUsdHigh, 1 * 0.010);
      assert.equal(estimate.totalEstimatedCostPerRunLow, 1 * 0.006 + 1 * 0.010);
      assert.equal(estimate.totalEstimatedCostPerRunHigh, 3 * 0.006 + 1 * 0.010);
      assert.ok(
        estimate.totalEstimatedCostPerRunLow <= estimate.totalEstimatedCostPerRun &&
          estimate.totalEstimatedCostPerRun <= estimate.totalEstimatedCostPerRunHigh,
        "the midpoint cost must sit inside the bounds"
      );
    } finally {
      unlinkSync(tmpFile);
    }
  });
});

describe("matrix runner resolution", () => {
  const MATRIX_STEPS_YAML = `
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: npm ci
`;

  function writeTempYaml(name: string, yaml: string): string {
    const tmpFile = join(tmpdir(), `test-workflow-${name}-${Date.now()}.yml`);
    writeFileSync(tmpFile, yaml, "utf-8");
    return tmpFile;
  }

  it("parses a flow-style strategy matrix", () => {
    const tmpFile = writeTempYaml(
      "flow-strategy-matrix",
      [
        "name: Flow strategy matrix",
        "jobs:",
        "  build:",
        "    runs-on: ${{ matrix.os }}",
        "    strategy: { matrix: { os: [ubuntu-latest, windows-latest] } }",
        "    steps:",
        "      - uses: actions/checkout@v4",
      ].join("\n")
    );

    try {
      const job = estimateWorkflow(tmpFile, 1).jobs[0];
      assert.equal(job?.matrixCombinations, 2);
      assert.equal(job?.estimatedCostUsd, 0.006 + 0.01);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses a multiline flow-style matrix dimension", () => {
    const tmpFile = writeTempYaml(
      "multiline-flow-matrix",
      [
        "name: Multiline flow matrix",
        "jobs:",
        "  build:",
        "    strategy:",
        "      matrix:",
        "        os: [",
        "          ubuntu-latest,",
        "          windows-latest",
        "        ]",
        "    runs-on: ${{ matrix.os }}",
        "    steps:",
        "      - run: echo test",
      ].join("\n")
    );

    try {
      const job = estimateWorkflow(tmpFile, 1).jobs[0];
      assert.deepEqual(job?.matrix[0]?.values, ["ubuntu-latest", "windows-latest"]);
      assert.equal(job?.matrixCombinations, 2);
      assert.equal(job?.runner, "windows");
      assert.equal(job?.estimatedCostUsd, 0.006 + 0.01);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses a flow-style matrix dimension with a separate opening bracket", () => {
    const tmpFile = writeTempYaml(
      "split-flow-matrix",
      [
        "name: Split flow matrix",
        "jobs:",
        "  build:",
        "    strategy:",
        "      matrix:",
        "        os:",
        "          [",
        "            ubuntu-latest,",
        "            windows-latest",
        "          ]",
        "    runs-on: ${{ matrix.os }}",
        "    steps:",
        "      - run: echo test",
      ].join("\n")
    );

    try {
      const job = estimateWorkflow(tmpFile, 1).jobs[0];
      assert.deepEqual(job?.matrix[0]?.values, ["ubuntu-latest", "windows-latest"]);
      assert.equal(job?.matrixCombinations, 2);
      assert.equal(job?.runner, "windows");
      assert.equal(job?.estimatedCostUsd, 0.006 + 0.01);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("bills each matrix combination on the runner it resolves to", () => {
    // checkout spans 1-25s (midpoint 13s) and npm ci 15-120s (midpoint 68s),
    // so every combination bills 2 rounded minutes. Before the fix the literal
    // \${{ matrix.os }} label was classified as unknown and all three
    // combinations cost $0, ignoring the macOS and Windows runners entirely.
    const tmpFile = writeTempYaml(
      "matrix-os",
      `
name: Matrix OS Test
jobs:
  job1:
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest, windows-latest]
    runs-on: \${{ matrix.os }}
${MATRIX_STEPS_YAML}
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 3);
      assert.equal(job.runner, "macos");
      assert.equal(job.runnerLabel, "${{ matrix.os }}");
      // 2 minutes each at $0.006, $0.062 and $0.010. Bounds: 16s is one
      // rounded minute, 145s is three.
      assert.equal(job.estimatedCostUsd, 2 * (0.006 + 0.062 + 0.010));
      assert.equal(job.estimatedCostUsdLow, 1 * (0.006 + 0.062 + 0.010));
      assert.equal(job.estimatedCostUsdHigh, 0.234);
      assert.equal(estimate.totalEstimatedCostPerRun, 2 * (0.006 + 0.062 + 0.010));
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses an inline matrix mapping", () => {
    const tmpFile = writeTempYaml(
      "inline-matrix",
      `
name: Inline Matrix Test
jobs:
  job1:
    strategy:
      matrix: { os: [ubuntu-latest, windows-latest] }
    runs-on: \${{ matrix.os }}
${MATRIX_STEPS_YAML}
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0]?.matrixCombinations, 2);
      assert.equal(estimate.jobs[0]?.runner, "windows");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes unicode escapes in inline matrix values", () => {
    const tmpFile = writeTempYaml(
      "inline-matrix-unicode",
      String.raw`
name: Inline Matrix Unicode Test
jobs:
  job1:
    strategy:
      matrix: { label: ["a\u0020b", "\U0001D11E"] }
    runs-on: ubuntu-latest
${MATRIX_STEPS_YAML}
`
    );

    try {
      assert.deepEqual(
        estimateWorkflow(tmpFile, 1).jobs[0]?.matrix[0]?.values,
        ["a b", String.fromCodePoint(0x1d11e)]
      );
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("keeps empty values in inline matrix lists", () => {
    const tmpFile = writeTempYaml(
      "inline-matrix-empty-value",
      `
name: Inline Matrix Empty Value
jobs:
  build:
    strategy:
      matrix: { label: [, linux] }
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`
    );

    try {
      const job = estimateWorkflow(tmpFile, 1).jobs[0];
      assert.deepEqual(job.matrix[0]?.values, ["", "linux"]);
      assert.equal(job.matrixCombinations, 2);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("ignores a trailing comma in an inline matrix value list", () => {
    const tmpFile = writeTempYaml(
      "inline-matrix-trailing-comma",
      `
name: Inline Matrix Trailing Comma Test
jobs:
  job1:
    strategy:
      matrix: { os: [ubuntu-latest, windows-latest,] }
    runs-on: \${{ matrix.os }}
${MATRIX_STEPS_YAML}
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0]?.matrixCombinations, 2);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("keeps commas inside quoted inline matrix values", () => {
    const tmpFile = writeTempYaml(
      "inline-matrix-comma",
      `
name: Inline Matrix Comma Test
jobs:
  job1:
    strategy:
      matrix: { version: ["18,20", "22"] }
    runs-on: ubuntu-latest
${MATRIX_STEPS_YAML}
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0]?.matrixCombinations, 2);
      assert.deepEqual(estimate.jobs[0]?.matrix[0]?.values, ["18,20", "22"]);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("does not treat backslashes as escapes in single-quoted matrix values", () => {
    const tmpFile = writeTempYaml(
      "inline-matrix-single-quote-backslash",
      `
name: Inline Matrix Single Quote Backslash Test
jobs:
  job1:
    strategy:
      matrix: { label: ['a\\', linux] }
    runs-on: ubuntu-latest
${MATRIX_STEPS_YAML}
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0]?.matrixCombinations, 2);
      assert.deepEqual(estimate.jobs[0]?.matrix[0]?.values, ["a\\", "linux"]);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses multiline flow matrices with backslashes in single-quoted values", () => {
    const tmpFile = writeTempYaml(
      "multiline-flow-single-quote-backslash",
      `
name: Multiline Flow Single Quote Backslash Test
jobs:
  job1:
    strategy:
      matrix:
        label: ['a\\',
          linux]
    runs-on: ubuntu-latest
${MATRIX_STEPS_YAML}
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0]?.matrixCombinations, 2);
      assert.deepEqual(estimate.jobs[0]?.matrix[0]?.values, ["a\\", "linux"]);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("keeps braces inside quoted inline matrix values", () => {
    const tmpFile = writeTempYaml(
      "inline-matrix-braces",
      `
name: Inline Matrix Braces Test
jobs:
  job1:
    strategy:
      matrix: { label: ["{linux}", ubuntu-latest] }
    runs-on: ubuntu-latest
${MATRIX_STEPS_YAML}
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0]?.matrixCombinations, 2);
      assert.deepEqual(estimate.jobs[0]?.matrix[0]?.values, ["{linux}", "ubuntu-latest"]);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("resolves a matrix of one platform to that platform's rate", () => {
    const tmpFile = writeTempYaml(
      "matrix-ubuntu",
      `
name: Matrix Ubuntu Test
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-22.04, ubuntu-24.04]
    runs-on: \${{ matrix.os }}
${MATRIX_STEPS_YAML}
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.runner, "ubuntu");
      // Two combinations, each 2 rounded minutes on ubuntu.
      assert.equal(job.estimatedCostUsd, 2 * 2 * 0.006);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("resolves every dimension of a multi-dimensional matrix", () => {
    // os is written as a block list and node as an inline one, so both parser
    // paths feed the resolution. Four combinations: ubuntu and macos, twice
    // each, each billing 2 rounded minutes.
    const tmpFile = writeTempYaml(
      "matrix-multi",
      `
name: Matrix Multi Test
jobs:
  build:
    strategy:
      matrix:
        os:
          - ubuntu-latest
          - macos-latest
        node: [18, 20]
    runs-on: \${{ matrix.os }}
${MATRIX_STEPS_YAML}
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 4);
      assert.equal(job.runner, "macos");
      assert.equal(job.estimatedCostUsd, 2 * 2 * 0.006 + 2 * 2 * 0.062);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("resolves a quoted key in an inline matrix array", () => {
    const tmpFile = writeTempYaml(
      "matrix-quoted-inline-key",
      `
name: Quoted Inline Matrix Key Test
jobs:
  build:
    strategy:
      matrix:
        "os": [ubuntu-latest, macos-latest]
    runs-on: \${{ matrix.os }}
${MATRIX_STEPS_YAML}
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 2);
      assert.equal(job.runner, "macos");
      assert.equal(job.estimatedCostUsd, 2 * (0.006 + 0.062));
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("resolves a quoted key in a block matrix list", () => {
    const tmpFile = writeTempYaml(
      "matrix-quoted-block-key",
      `
name: Quoted Block Matrix Key Test
jobs:
  build:
    strategy:
      matrix:
        "os":
          - ubuntu-latest
          - macos-latest
    runs-on: \${{ matrix.os }}
${MATRIX_STEPS_YAML}
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 2);
      assert.equal(job.runner, "macos");
      assert.equal(job.estimatedCostUsd, 2 * (0.006 + 0.062));
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("resolves a quoted key with whitespace before the colon", () => {
    const tmpFile = writeTempYaml(
      "matrix-quoted-block-key-space",
      `
name: Quoted Block Matrix Key Whitespace Test
jobs:
  build:
    strategy:
      matrix:
        "os" :
          - ubuntu-latest
          - macos-latest
    runs-on: \${{ matrix.os }}
${MATRIX_STEPS_YAML}
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 2);
      assert.equal(job.runner, "macos");
      assert.equal(job.estimatedCostUsd, 2 * (0.006 + 0.062));
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("keeps the self-hosted rate for expressions it cannot resolve", () => {
    // The matrix has no runner dimension, so the label cannot be substituted
    // and stays on the unknown rate rather than guessing a platform.
    const tmpFile = writeTempYaml(
      "matrix-unresolved",
      `
name: Matrix Unresolved Test
jobs:
  build:
    strategy:
      matrix:
        node: [18, 20]
    runs-on: \${{ matrix.runner }}
${MATRIX_STEPS_YAML}
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10, 0.005);
      const job = estimate.jobs[0];
      assert.equal(job.runner, "unknown");
      // Two combinations, each 2 rounded minutes at the custom rate.
      assert.equal(job.estimatedCostUsd, 2 * 2 * 0.005);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("bills each matrix combination on the runner it resolves to with include and exclude", () => {
    // 2 os * 2 node = 4 combinations.
    // Exclude 1 (macos-latest, 18).
    // Include 1 windows (windows-latest, 20) and 1 macos (macos-latest, 22).
    // Final combinations:
    // - ubuntu-latest, 18 (ubuntu)
    // - ubuntu-latest, 20 (ubuntu)
    // - macos-latest, 20 (macos)
    // - windows-latest, 20 (windows)
    // - macos-latest, 22 (macos)
    // Total 5 combinations: 2 ubuntu ($0.006), 2 macos ($0.062), 1 windows ($0.010).
    // 2 billed minutes per combination:
    // (2 * 2 * 0.006) + (2 * 2 * 0.062) + (1 * 2 * 0.010) = 0.024 + 0.248 + 0.020 = 0.292.
    const tmpFile = writeTempYaml(
      "matrix-runner-include-exclude",
      `
name: Matrix Runner Include Exclude Test
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
        node: [18, 20]
        exclude:
          - os: macos-latest
            node: 18
        include:
          - os: windows-latest
            node: 20
          - os: macos-latest
            node: 22
    runs-on: \${{ matrix.os }}
${MATRIX_STEPS_YAML}
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 5);
      assert.equal(job.runner, "macos");
      assert.equal(
        job.estimatedCostUsd,
        0.292
      );
    } finally {
      unlinkSync(tmpFile);
    }
  });
});

describe("matrix combinations with include and exclude", () => {
  function writeTempYaml(name: string, yaml: string): string {
    const tmpFile = join(tmpdir(), `test-workflow-${name}-${Date.now()}.yml`);
    writeFileSync(tmpFile, yaml, "utf-8");
    return tmpFile;
  }

  it("reports zero combinations for an explicitly empty inline dimension", () => {
    const tmpFile = writeTempYaml(
      "matrix-empty-inline-dimension",
      [
        "name: Empty inline matrix",
        "jobs:",
        "  build:",
        "    runs-on: ubuntu-latest",
        "    strategy:",
        "      matrix:",
        "        os: []",
        "    steps:",
        "      - run: echo hello",
      ].join("\n")
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs[0]?.matrixCombinations, 0);
      assert.equal(estimate.jobs[0]?.estimatedTotalSeconds, 0);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("reports zero combinations for an empty dimension in an inline matrix mapping", () => {
    const tmpFile = writeTempYaml(
      "matrix-empty-inline-mapping-dimension",
      [
        "name: Empty inline mapping matrix",
        "jobs:",
        "  build:",
        "    runs-on: ubuntu-latest",
        "    strategy:",
        "      matrix: { os: [] }",
        "    steps:",
        "      - run: echo hello",
      ].join("\n")
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs[0]?.matrixCombinations, 0);
      assert.equal(estimate.jobs[0]?.estimatedTotalSeconds, 0);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("ignores an unparseable value in an inline matrix mapping", () => {
    const tmpFile = writeTempYaml(
      "matrix-unparseable-inline-mapping-value",
      [
        "name: Unparseable inline mapping matrix",
        "jobs:",
        "  build:",
        "    runs-on: ubuntu-latest",
        "    strategy:",
        "      matrix: { os: ${{ fromJSON(inputs.os) }} }",
        "    steps:",
        "      - run: echo hello",
      ].join("\n")
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs[0]?.matrixCombinations, 1);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("keeps empty strings in block matrix value lists", () => {
    const tmpFile = writeTempYaml(
      "matrix-empty-block-value",
      `
name: Matrix Empty Block Value Test
jobs:
  build:
    strategy:
      matrix:
        label:
          - ""
          - linux
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`
    );

    try {
      const job = estimateWorkflow(tmpFile, 10).jobs[0];
      assert.deepEqual(job.matrix[0]?.values, ["", "linux"]);
      assert.equal(job.matrixCombinations, 2);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("keeps bare empty items in block matrix value lists", () => {
    const tmpFile = writeTempYaml(
      "matrix-bare-empty-block-value",
      `
name: Matrix Bare Empty Block Value Test
jobs:
  build:
    strategy:
      matrix:
        label:
        -
        - linux
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`
    );

    try {
      const job = estimateWorkflow(tmpFile, 10).jobs[0];
      assert.deepEqual(job.matrix[0]?.values, ["", "linux"]);
      assert.equal(job.matrixCombinations, 2);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("adds include entries to combination count instead of multiplying", () => {
    // 2 os values * 2 node values = 4 base combinations.
    // include adds 2 combinations for 6 total jobs.
    // Before the fix, the 2 include items doubled the combinations to 8.
    const tmpFile = writeTempYaml(
      "matrix-include",
      `
name: Matrix Include Test
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
        node: [18, 20]
        include:
          - os: windows-latest
            node: 20
          - os: macos-latest
            node: 22
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: npm ci
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 6);
      // Checkout (1-25s) and npm ci (15-120s) sum to 16-145s (midpoint 81s),
      // which rounds up to 2 billed minutes per combination.
      // 6 combinations * 2 minutes * $0.006 (ubuntu) = $0.072.
      assert.equal(job.estimatedCostUsd, 6 * 2 * 0.006);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("keeps commas inside quoted inline include values", () => {
    const tmpFile = writeTempYaml(
      "matrix-include-quoted-comma",
      `
name: Matrix Include Quoted Comma Test
jobs:
  build:
    strategy:
      matrix:
        version: [18, 20]
        include: [{ version: "18,20" }]
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0]?.matrixCombinations, 3);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("subtracts exclude entries from combination count", () => {
    // 2 os * 2 node = 4 combinations, minus 1 exclude = 3 jobs.
    const tmpFile = writeTempYaml(
      "matrix-exclude",
      `
name: Matrix Exclude Test
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
        node: [18, 20]
        exclude:
          - os: macos-latest
            node: 18
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: npm ci
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 3);
      assert.equal(job.estimatedCostUsd, 3 * 2 * 0.006);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("handles include and exclude together in the same matrix", () => {
    // 4 base - 1 exclude + 2 include = 5 jobs.
    const tmpFile = writeTempYaml(
      "matrix-include-exclude",
      `
name: Matrix Include Exclude Test
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
        node: [18, 20]
        exclude:
          - os: macos-latest
            node: 18
        include:
          - os: windows-latest
            node: 20
          - os: macos-latest
            node: 22
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: npm ci
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 5);
      assert.equal(job.estimatedCostUsd, 5 * 2 * 0.006);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("counts include items when no base dimensions are defined", () => {
    const tmpFile = writeTempYaml(
      "matrix-include-only",
      `
name: Matrix Include Only Test
jobs:
  build:
    strategy:
      matrix:
        include:
          - os: ubuntu-latest
            node: 18
          - os: macos-latest
            node: 20
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: npm ci
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 2);
      assert.equal(job.estimatedCostUsd, 2 * 2 * 0.006);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("subtracts multiple combinations when an exclude block is partial", () => {
    // 2 os * 2 node = 4 base combinations.
    // exclude only specifies os: macos-latest, matching both (macos-latest, 18)
    // and (macos-latest, 20), leaving 2 combinations instead of 3.
    const tmpFile = writeTempYaml(
      "matrix-partial-exclude",
      `
name: Matrix Partial Exclude Test
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
        node: [18, 20]
        exclude:
          - os: macos-latest
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: npm ci
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 2);
      assert.equal(job.estimatedCostUsd, 2 * 2 * 0.006);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("bills dynamic runs-on correctly with partial exclude", () => {
    // 2 os * 2 node = 4 base combinations.
    // Exclude os: macos-latest leaves only the 2 ubuntu combinations.
    const tmpFile = writeTempYaml(
      "matrix-runner-partial-exclude",
      `
name: Matrix Runner Partial Exclude Test
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
        node: [18, 20]
        exclude:
          - os: macos-latest
    runs-on: \${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: npm ci
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 2);
      assert.equal(job.runner, "ubuntu");
      assert.equal(job.estimatedCostUsd, 2 * 2 * 0.006);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("bills dynamic runs-on correctly for include-only matrix", () => {
    const tmpFile = writeTempYaml(
      "matrix-runner-include-only",
      `
name: Matrix Runner Include Only Test
jobs:
  build:
    strategy:
      matrix:
        include:
          - os: ubuntu-latest
            node: 18
          - os: macos-latest
            node: 20
    runs-on: \${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: npm ci
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 2);
      assert.equal(job.runner, "macos");
      assert.equal(job.estimatedCostUsd, 1 * 2 * 0.006 + 1 * 2 * 0.062);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("calculates matrix combinations correctly across dimension structures", () => {
    assert.equal(computeMatrixCombinationsForTest([]), 1);
    assert.equal(
      computeMatrixCombinationsForTest([{ key: "os", values: ["ubuntu", "macos"] }]),
      2
    );
    assert.equal(
      computeMatrixCombinationsForTest([
        { key: "os", values: ["ubuntu", "macos"] },
        { key: "node", values: ["18", "20"] },
        { key: "include", values: ["windows, 20", "macos, 22"] },
      ]),
      6
    );
    assert.equal(
      computeMatrixCombinationsForTest([
        { key: "os", values: ["ubuntu", "macos"] },
        { key: "node", values: ["18", "20"] },
        { key: "exclude", values: ["macos, 18"] },
      ]),
      3
    );
    assert.equal(
      computeMatrixCombinationsForTest([
        { key: "os", values: ["ubuntu", "macos"] },
        { key: "node", values: ["18", "20"] },
        { key: "exclude", values: ["os: macos"] },
      ]),
      2
    );
  });

  it("reports zero combinations when every matrix entry is excluded", () => {
    assert.equal(
      computeMatrixCombinationsForTest([
        { key: "os", values: ["ubuntu-latest"] },
        { key: "exclude", values: ["os: ubuntu-latest"] },
      ]),
      0
    );
  });

  it("does not apply a later include rule to a combination added by include", () => {
    // GitHub evaluates each include rule against the original combinations.
    // The second rule therefore adds a fourth job instead of modifying the
    // combination created by the first rule.
    assert.equal(
      computeMatrixCombinationsForTest([
        { key: "fruit", values: ["apple"] },
        { key: "animal", values: ["cat", "dog"] },
        {
          key: "include",
          values: ["fruit: banana", "fruit: banana, animal: cat"],
        },
      ]),
      4
    );
  });

  it("resolves quoted keys in matrix include entries", () => {
    const tmpFile = writeTempYaml(
      "matrix-quoted-include-key",
      `
name: Matrix Quoted Include Key Test
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest]
        include:
          - "os": macos-latest
    runs-on: \${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 2);
      assert.equal(job.estimatedCostUsd, 0.006 + 0.062);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("resolves quoted keys in matrix exclude entries", () => {
    const tmpFile = writeTempYaml(
      "matrix-quoted-exclude-key",
      `
name: Matrix Quoted Exclude Key Test
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
        exclude:
          - "os": macos-latest
    runs-on: \${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0].matrixCombinations, 1);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("resolves quoted keys in inline matrix include and exclude objects", () => {
    const tmpFile = writeTempYaml(
      "matrix-quoted-inline-objects",
      `
name: Matrix Quoted Inline Objects Test
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
        exclude: [{ "os": macos-latest }]
        include: [{ "os": windows-latest }]
    runs-on: \${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0].matrixCombinations, 2);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses indentless matrix include lists", () => {
    const tmpFile = writeTempYaml(
      "matrix-indentless-include",
      `
name: Indentless Matrix Include Test
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest]
        include:
        - os: macos-latest
    runs-on: \${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: npm ci
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 2);
      assert.equal(job.estimatedCostUsd, 2 * 0.006 + 2 * 0.062);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses indentless base matrix value lists", () => {
    const tmpFile = writeTempYaml(
      "matrix-indentless-values",
      `
name: Indentless Matrix Values Test
jobs:
  build:
    strategy:
      matrix:
        os:
        - ubuntu-latest
        - macos-latest
    runs-on: \${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
`
    );

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const job = estimate.jobs[0];
      assert.equal(job.matrixCombinations, 2);
      assert.equal(job.estimatedCostUsd, 0.006 + 0.062);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses matrix include entries written with a bare sequence dash", () => {
    const tmpFile = writeTempYaml(
      "matrix-bare-dash-include",
      `
name: Bare Dash Matrix Include Test
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest]
        include:
          -
            os: macos-latest
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
`
    );

    try {
      const job = estimateWorkflow(tmpFile, 10).jobs[0];
      assert.equal(job.matrixCombinations, 2);
      assert.equal(job.matrix?.find((dimension) => dimension.key === "include")?.values[0], "os: macos-latest");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("matches exclusions against quoted block matrix values", () => {
    const tmpFile = writeTempYaml(
      "matrix-quoted-values",
      `
name: Quoted Matrix Values Test
jobs:
  build:
    strategy:
      matrix:
        os:
          - "ubuntu-latest"
          - "macos-latest"
        exclude:
          - os: macos-latest
    runs-on: \${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
`
    );

    try {
      const job = estimateWorkflow(tmpFile, 10).jobs[0];
      assert.equal(job.matrixCombinations, 1);
      assert.equal(job.estimatedCostUsd, 0.006);
    } finally {
      unlinkSync(tmpFile);
    }
  });
});

describe("step duration heuristics", () => {
  it("does not bill a step named 'Published ...' as a publish action", () => {
    // /publish/i matched "Published content identity scan", a shell one-liner
    // that measured 0.1s, and estimated it at a minute.
    const r = estimateStepDurationForTest(
      "Published content identity scan",
      undefined,
      'if [ -z "$FORBIDDEN" ]; then echo ok; fi'
    );
    // It must fall through to generic rather than match the publish heuristic,
    // which starts at 5s. A tenth-of-a-second shell step has to be reachable.
    const publish = estimateStepDurationForTest("Publish to npm", undefined, "npm publish");
    assert.notDeepEqual(r, publish, "matched the publish heuristic");
    assert.equal(r.low, 0, `a trivial shell step must be reachable, got ${r.low}s`);
  });

  it("still recognises a real deploy step", () => {
    const r = estimateStepDurationForTest(
      "Deploy to Cloudflare Pages",
      "cloudflare/wrangler-action@v3",
      undefined
    );
    assert.deepEqual(r, { low: 8, high: 90 });
  });

  it("only estimates AWS actions from the uses field", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Run AWS CLI", undefined, "echo aws-actions/example"),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Deploy", "aws-actions/configure-aws-credentials@v4", undefined),
      { low: 3, high: 25 }
    );
  });

  it("does not classify a different action owner containing aws-actions", () => {
    assert.deepEqual(
      estimateStepDurationForTest("step", "evil/aws-actions/fake@v1"),
      { low: 0, high: 60 }
    );
  });

  it("only estimates Google Cloud actions from the uses field", () => {
    assert.deepEqual(
      estimateStepDurationForTest(
        "Mention google-github-actions/ in a note",
        undefined,
        "echo google-github-actions/example"
      ),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Deploy", "google-github-actions/deploy@v1", undefined),
      { low: 3, high: 25 }
    );
  });

  it("does not classify a valid foreign action owner as a Google Cloud action", () => {
    const tmpFile = join(tmpdir(), `test-workflow-foreign-google-action-${Date.now()}.yml`);
    const yaml = `
name: Foreign Google Action Test
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Foreign action
        uses: evil-google-github-actions/fake@v1
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const step = estimateWorkflow(tmpFile, 1).jobs[0]?.steps[0];
      assert.equal(step?.uses, "evil-google-github-actions/fake@v1");
      assert.equal(step?.estimatedSecondsLow, 0);
      assert.equal(step?.estimatedSecondsHigh, 60);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("does not treat a similarly named action as actions/checkout", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Checkout", "vendor/actions/checkout-extra@v1", undefined),
      { low: 0, high: 60 }
    );
  });

  it("does not treat a similarly named action as actions/setup-node", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Setup", "actions/setup-node-fork@v1", undefined),
      { low: 0, high: 60 }
    );
  });

  it("only estimates Docker build-push from the official uses field", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Build", "acme/docker/build-push-action-fork@v1", undefined),
      { low: 3, high: 30 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Build", "docker/build-push-action@v6", undefined),
      { low: 45, high: 300 }
    );
  });

  it("only estimates Docker login from the official uses field", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Docker login-action wrapper", undefined, "echo docker/login-action"),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Login", "acme/docker/login-action-fork@v1", undefined),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Login", "docker/login-action@v3", undefined),
      { low: 1, high: 8 }
    );
  });

  it("only estimates setup-go from the official uses field", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Setup", "acme/actions/setup-go-fork@v1", undefined),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Setup", undefined, "echo actions/setup-go@v4"),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Setup", "actions/setup-go@v4", undefined),
      { low: 2, high: 20 }
    );
  });

  it("matches setup-node only in uses through the full workflow path", () => {
    assert.deepEqual(
      estimateStepDurationForTest("actions/setup-node@v4", undefined, "echo ok"),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Setup", undefined, "echo actions/setup-node@v4"),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Setup", "actions/setup-node@v4", undefined),
      { low: 1, high: 25 }
    );

    const tmpFile = join(tmpdir(), `test-workflow-setup-node-fields-${Date.now()}.yml`);
    writeFileSync(
      tmpFile,
      `
name: Setup Node Field Scope Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: actions/setup-node@v4
        run: echo ok
      - name: Shell command
        run: echo actions/setup-node@v4
      - name: Setup Node
        uses: actions/setup-node@v4
`,
      "utf-8"
    );

    try {
      const steps = estimateWorkflow(tmpFile, 1).jobs[0]?.steps;
      assert.deepEqual(
        steps?.map((step) => ({ low: step.estimatedSecondsLow, high: step.estimatedSecondsHigh })),
        [
          { low: 0, high: 60 },
          { low: 0, high: 60 },
          { low: 1, high: 25 },
        ]
      );
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("matches setup-python only in uses through the full workflow path", () => {
    assert.deepEqual(
      estimateStepDurationForTest("actions/setup-python@v4", undefined, "echo ok"),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Setup", undefined, "echo actions/setup-python@v4"),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Setup", "actions/setup-python-fork@v1", undefined),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Setup", "foo actions/setup-python@v4", undefined),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Setup", "actions/setup-python@v4", undefined),
      { low: 2, high: 20 }
    );

    const tmpFile = join(tmpdir(), `test-workflow-setup-python-fields-${Date.now()}.yml`);
    writeFileSync(
      tmpFile,
      `
name: Setup Python Field Scope Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Invalid action reference
        uses: foo actions/setup-python@v4
      - name: Setup Python
        uses: actions/setup-python@v4
`,
      "utf-8"
    );

    try {
      const steps = estimateWorkflow(tmpFile, 1).jobs[0]?.steps;
      assert.deepEqual(
        steps?.map((step) => ({ low: step.estimatedSecondsLow, high: step.estimatedSecondsHigh })),
        [
          { low: 0, high: 60 },
          { low: 2, high: 20 },
        ]
      );
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("matches setup-java only in uses through the full workflow path", () => {
    const tmpFile = join(tmpdir(), `test-workflow-setup-java-fields-${Date.now()}.yml`);
    writeFileSync(
      tmpFile,
      `
name: Setup Java Field Scope Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: actions/setup-java@v4
        run: echo ok
      - name: Shell command
        run: echo actions/setup-java@v4
      - name: Setup Java
        uses: actions/setup-java@v4
`,
      "utf-8"
    );

    try {
      const steps = estimateWorkflow(tmpFile, 1).jobs[0]?.steps;
      assert.deepEqual(
        steps?.map((step) => ({ low: step.estimatedSecondsLow, high: step.estimatedSecondsHigh })),
        [
          { low: 0, high: 60 },
          { low: 0, high: 60 },
          { low: 5, high: 35 },
        ]
      );
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("does not estimate another owner's cache action as actions/cache", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Cache", "acme/actions/cache@v1", undefined),
      { low: 0, high: 60 }
    );
  });

  it("only estimates download-artifact from the official uses field", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Download", "acme/actions/download-artifact-fork@v1", undefined),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Download", undefined, "echo actions/download-artifact@v4"),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Download", "actions/download-artifact@v4", undefined),
      { low: 2, high: 20 }
    );
  });

  it("does not estimate a similarly named action as actions/upload-artifact", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Upload", "acme/actions/upload-artifact-fork@v1", undefined),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Upload", "actions/upload-artifact@v4", undefined),
      { low: 3, high: 25 }
    );
  });

  it("estimates the official cache action through a workflow", () => {
    const tmpFile = join(tmpdir(), `test-workflow-actions-cache-${Date.now()}.yml`);
    writeFileSync(
      tmpFile,
      `
name: Official Cache Action Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Cache dependencies
        uses: actions/cache@v4
`,
      "utf-8"
    );

    try {
      const step = estimateWorkflow(tmpFile, 1).jobs[0]?.steps[0];
      assert.deepEqual(
        {
          low: step?.estimatedSecondsLow,
          high: step?.estimatedSecondsHigh,
        },
        { low: 2, high: 20 }
      );
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("only detects checkout from the uses field", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Run command", undefined, "echo actions/checkout@v4"),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("actions/checkout@v4", undefined, "echo ok"),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Checkout", "actions/checkout@v4", undefined),
      { low: 1, high: 25 }
    );
  });

  it("recognises a real publish step", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Publish to npm", undefined, "npm publish"),
      { low: 5, high: 45 }
    );
  });

  it("does not treat commands beginning with test as npm test runs", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Run testing", undefined, "npm run testing"),
      { low: 0, high: 60 }
    );
  });

  it("does not treat npm scripts beginning with build as npm builds", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Build tooling", undefined, "npm run builder"),
      { low: 0, high: 60 }
    );
  });

  it("does not treat yarn scripts beginning with build as yarn builds", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Build tooling", undefined, "yarn builder"),
      { low: 0, high: 60 }
    );
  });

  it("recognises yarn run build as a yarn build", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Build project", undefined, "yarn run build"),
      { low: 15, high: 150 }
    );
  });

  it("requires a complete yarn install command token", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Install package", undefined, "yarn install-package"),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Install dependencies", undefined, "yarn install --immutable"),
      { low: 15, high: 120 }
    );
  });

  it("requires a complete npm install command token", () => {
    for (const command of ["npm installable", "npm install-script", "npm install.foo", "npm install=prod"]) {
      assert.deepEqual(
        estimateStepDurationForTest("Dependency check", undefined, command),
        { low: 0, high: 60 },
        command
      );
    }
    assert.deepEqual(
      estimateStepDurationForTest("Install dependencies", undefined, "npm install --legacy-peer-deps"),
      { low: 15, high: 120 }
    );
  });

  it("requires a complete npm test command token", () => {
    for (const command of ["npm test-script", "npm test.foo", "npm test=prod"]) {
      assert.deepEqual(
        estimateStepDurationForTest("Dependency check", undefined, command),
        { low: 0, high: 60 },
        command
      );
    }
    assert.deepEqual(
      estimateStepDurationForTest("Test project", undefined, "npm test -- --runInBand"),
      { low: 20, high: 300 }
    );
  });

  it("requires a complete npm lint command token", () => {
    for (const command of ["npm linting", "npm lint-script", "npm lint.foo", "npm lint=ci"]) {
      assert.deepEqual(
        estimateStepDurationForTest("Dependency check", undefined, command),
        { low: 0, high: 60 },
        command
      );
    }
    assert.deepEqual(
      estimateStepDurationForTest("Lint project", undefined, "npm run lint -- --max-warnings=0"),
      { low: 5, high: 60 }
    );
  });

  it("requires a complete yarn test command token", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Dependency check", undefined, "yarn testing"),
      { low: 0, high: 60 }
    );
    assert.deepEqual(
      estimateStepDurationForTest("Test project", undefined, "yarn test --runInBand"),
      { low: 20, high: 300 }
    );
  });

  it("requires a complete pnpm install command token", () => {
    assert.deepEqual(
      estimateStepDurationForTest("Install", undefined, "pnpm install-package"),
      { low: 0, high: 60 }
    );
  });
});

describe("estimated ranges against measured runs", () => {
  // Every figure below was measured from real workflow runs via the Actions
  // API, not chosen to make the test pass. A range that excludes the truth is
  // worse than no range, so this is the acceptance criterion for the estimator.
  const MEASURED: Array<[string, string | undefined, string | undefined, number, boolean]> = [
    ["Checkout", "actions/checkout@v4", undefined, 13.7, true],
    ["Checkout", "actions/checkout@v4", undefined, 1.0, false],
    ["Setup Node", "actions/setup-node@v4", undefined, 8.9, true],
    ["Install dependencies", undefined, "npm ci", 24.0, true],
    ["Build site", undefined, "npm run build", 21.7, true],
    ["Deploy to Cloudflare Pages", "cloudflare/wrangler-action@v3", undefined, 21.6, true],
    ["Venue data guard", undefined, "npm run guard:venues", 2.2, true],
    ["Purge Cloudflare edge cache", undefined, "curl -sS -X POST", 0.1, true],
    ["Long shell step", undefined, "bash ./do-a-lot.sh", 49.0, false],
  ];

  for (const [name, uses, run, measured, cached] of MEASURED) {
    it(`brackets ${measured}s for "${name}"`, () => {
      const r = estimateStepDurationForTest(name, uses, run, cached);
      assert.ok(
        measured >= r.low && measured <= r.high,
        `measured ${measured}s outside predicted ${r.low}-${r.high}s`
      );
    });
  }

  it("keeps every range ordered and non-negative", () => {
    for (const [name, uses, run] of MEASURED) {
      for (const cached of [true, false]) {
        const r = estimateStepDurationForTest(name, uses, run, cached);
        assert.ok(r.low >= 0, `${name}: negative low bound`);
        assert.ok(r.high >= r.low, `${name}: high bound below low bound`);
      }
    }
  });

  it("a declared cache narrows the range without moving the floor", () => {
    const cold = estimateStepDurationForTest("Install", undefined, "npm ci", false);
    const warm = estimateStepDurationForTest("Install", undefined, "npm ci", true);
    assert.equal(warm.low, cold.low, "the fast case is unchanged by caching");
    assert.ok(warm.high < cold.high, "caching should lower the slow case");
  });
});

describe("cache detection", () => {
  it("finds cache: nested under a setup action", () => {
    const wf = [
      "jobs:", "  a:", "    steps:",
      "      - uses: actions/setup-node@v4",
      "        with:", "          node-version: 20", "          cache: npm",
    ].join("\n");
    assert.equal(detectsCachingForTest(wf), true);
  });

  it("finds cache: when the setup action value is quoted", () => {
    const wf = [
      "jobs:", "  a:", "    steps:",
      "      - uses: \"actions/setup-node@v4\"",
      "        with:", "          cache: npm",
    ].join("\n");
    assert.equal(detectsCachingForTest(wf), true);
  });

  it("finds cache: when the YAML key is quoted", () => {
    const wf = [
      "jobs:", "  a:", "    steps:",
      "      - uses: actions/setup-node@v4",
      "        with:", "          \"cache\": npm",
    ].join("\n");
    assert.equal(detectsCachingForTest(wf), true);
  });

  it("finds an explicit actions/cache step", () => {
    assert.equal(detectsCachingForTest("      - uses: actions/cache@v4\n"), true);
  });

  it("finds split restore and save cache actions", () => {
    assert.equal(detectsCachingForTest("      - uses: actions/cache/restore@v4\n"), true);
    assert.equal(detectsCachingForTest("      - uses: actions/cache/save@v4\n"), true);
  });

  it("does not treat a similarly named action as actions/cache", () => {
    assert.equal(detectsCachingForTest("      - uses: actions/cache-control@v1\n"), false);
  });

  it("does not estimate a similarly named action as a cache step", () => {
    const tmpFile = join(tmpdir(), `test-workflow-cache-control-${Date.now()}.yml`);
    const yaml = `
name: Cache Control Action Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/cache-control@v1
      - name: Install dependencies
        run: npm ci
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      const cacheControl = estimate.jobs[0]?.steps[0];
      assert.deepEqual(
        {
          estimatedSecondsLow: cacheControl?.estimatedSecondsLow,
          estimatedSecondsHigh: cacheControl?.estimatedSecondsHigh,
        },
        { estimatedSecondsLow: 0, estimatedSecondsHigh: 60 }
      );
      assert.equal(estimate.cachingDetected, false);
      assert.deepEqual(estimate.hints, [
        'Job "build": Add actions/cache or use setup-node\'s built-in cache to speed up dependency installs.',
      ]);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("reports none when the workflow declares no cache", () => {
    const wf = [
      "jobs:", "  a:", "    steps:",
      "      - uses: actions/setup-node@v4",
      "        with:", "          node-version: 20",
    ].join("\n");
    assert.equal(detectsCachingForTest(wf), false);
  });

  it("does not treat an explicitly disabled setup cache as enabled", () => {
    const wf = [
      "jobs:", "  a:", "    steps:",
      "      - uses: actions/setup-node@v4",
      "        with:", "          cache: false",
    ].join("\n");
    assert.equal(detectsCachingForTest(wf), false);
  });

  it("does not treat empty or null setup cache values as enabled", () => {
    for (const value of ['""', "null", "~"]) {
      const wf = [
        "jobs:", "  a:", "    steps:",
        "      - uses: actions/setup-node@v4",
        "        with:", `          cache: ${value}`,
      ].join("\n");
      assert.equal(detectsCachingForTest(wf), false, `cache: ${value}`);
    }
  });

  it("ignores cache declarations in YAML comments", () => {
    const wf = [
      "jobs:", "  a:", "    steps:",
      "      # - uses: actions/cache@v4",
      "      - uses: actions/setup-node@v4",
      "        with:", "          node-version: 20",
      "          # cache: npm",
    ].join("\n");
    assert.equal(detectsCachingForTest(wf), false);
  });

  it("does not treat a later action's cache input as setup-node caching", () => {
    const wf = [
      "jobs:", "  a:", "    steps:",
      "      - uses: actions/setup-node@v4",
      "        with:", "          node-version: 20",
      "      - uses: example/action@v1",
      "        with:", "          cache: false",
    ].join("\n");
    assert.equal(detectsCachingForTest(wf), false);
  });
});

describe("multi-line run block scalar parsing", () => {
  it("collects script lines for block scalars with chomping indicators", () => {
    const forms = ["|", "|-", "|+", ">", ">-", ">+"];
    for (const header of forms) {
      const tmpFile = join(tmpdir(), `test-workflow-run-scalar-${Date.now()}-${Math.random()}.yml`);
      const yaml = `
name: Scalar Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Install and build
        run: ${header}
          npm ci
          npm run build
`;
      writeFileSync(tmpFile, yaml, "utf-8");

      try {
        const estimate = estimateWorkflow(tmpFile, 10);
        const step = estimate.jobs[0].steps[0];
        const expectedRun = header.startsWith("|") ? "npm ci\nnpm run build" : "npm ci npm run build";
        assert.equal(step.run, expectedRun, `failed to collect script for ${header}`);
        assert.equal(step.estimatedSecondsLow, 15, `underpriced low duration for ${header}`);
        assert.equal(step.estimatedSecondsHigh, 120, `underpriced high duration for ${header}`);
      } finally {
        unlinkSync(tmpFile);
      }
    }
  });

  it("collects script lines when the block scalar is inline with run", () => {
    const tmpFile = join(tmpdir(), `test-workflow-inline-run-scalar-${Date.now()}-${Math.random()}.yml`);
    const yaml = `
name: Inline Scalar Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: |
          npm ci
      - uses: actions/checkout@v4
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      const step = estimate.jobs[0].steps[0];
      assert.equal(step.run, "npm ci");
      assert.equal(step.estimatedSecondsLow, 15);
      assert.equal(step.estimatedSecondsHigh, 120);
      assert.equal(estimate.jobs[0].steps[1]?.uses, "actions/checkout@v4");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("does not join separate commands from a literal block into one command", () => {
    const tmpFile = join(tmpdir(), `test-workflow-literal-boundary-${Date.now()}-${Math.random()}.yml`);
    const yaml = `
name: Literal Boundary Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: |
          npm
          ci
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const step = estimateWorkflow(tmpFile, 1).jobs[0].steps[0];
      assert.equal(step.run, "npm\nci");
      assert.equal(step.estimatedSecondsLow, 0);
      assert.equal(step.estimatedSecondsHigh, 60);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("preserves paragraph breaks in folded run blocks", () => {
    const inlineTmpFile = join(tmpdir(), `test-workflow-folded-inline-paragraph-${Date.now()}.yml`);
    const inlineYaml = [
      "name: Folded Paragraph",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: >",
      "          first command",
      "",
      "          second paragraph",
    ].join("\n");
    const separateTmpFile = join(tmpdir(), `test-workflow-folded-separate-paragraph-${Date.now()}.yml`);
    const separateYaml = [
      "name: Folded Paragraph",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: Folded command",
      "        run: >",
      "          first command",
      "",
      "          second paragraph",
    ].join("\n");
    writeFileSync(inlineTmpFile, inlineYaml, "utf-8");
    writeFileSync(separateTmpFile, separateYaml, "utf-8");

    try {
      const inlineStep = estimateWorkflow(inlineTmpFile, 1).jobs[0].steps[0];
      const separateStep = estimateWorkflow(separateTmpFile, 1).jobs[0].steps[0];
      assert.equal(separateStep.run, "first command\nsecond paragraph");
      assert.equal(inlineStep.run, "first command\nsecond paragraph");
    } finally {
      unlinkSync(inlineTmpFile);
      unlinkSync(separateTmpFile);
    }
  });
});

describe("YAML step sequence parsing", () => {
  it("keeps a valid step whose run command is an empty string", () => {
    const tmpFile = join(tmpdir(), `test-workflow-empty-run-${Date.now()}.yml`);
    const yaml = `
name: Empty Run Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: ""
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs[0]?.steps.length, 1);
      assert.equal(estimate.jobs[0]?.steps[0]?.name, "unnamed step");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("collects steps written with a bare sequence dash", () => {
    const tmpFile = join(tmpdir(), `test-workflow-bare-step-dash-${Date.now()}.yml`);
    const yaml = `
name: Bare Step Dash Test
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      -
        name: Build
        run: npm test
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs[0]?.steps.length, 1);
      assert.equal(estimate.jobs[0]?.steps[0]?.name, "Build");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("collects steps from an indentless sequence", () => {
    const tmpFile = join(tmpdir(), `test-workflow-indentless-steps-${Date.now()}.yml`);
    const yaml = `
name: Indentless Steps Test
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
    - name: Build
      run: npm test
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs[0]?.steps.length, 1);
      assert.equal(estimate.jobs[0]?.steps[0]?.name, "Build");
      assert.equal(estimate.jobs[0]?.steps[0]?.run, "npm test");
    } finally {
      unlinkSync(tmpFile);
    }
  });
});

describe("workflow key parsing", () => {
  it("parses quoted step keys", () => {
    const tmpFile = join(tmpdir(), `test-workflow-quoted-step-keys-${Date.now()}.yml`);
    const yaml = `
name: Quoted Step Keys
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - "name": Checkout
        "uses": actions/checkout@v4
      - "run": npm test
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0]?.steps.length, 2);
      assert.equal(estimate.jobs[0]?.steps[0]?.name, "Checkout");
      assert.equal(estimate.jobs[0]?.steps[0]?.uses, "actions/checkout@v4");
      assert.equal(estimate.jobs[0]?.steps[1]?.run, "npm test");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses a quoted step key with whitespace before the colon", () => {
    const tmpFile = join(tmpdir(), `test-workflow-spaced-step-key-${Date.now()}.yml`);
    const yaml = `
name: Spaced Step Key
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - "run" : npm test
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0]?.steps.length, 1);
      assert.equal(estimate.jobs[0]?.steps[0]?.run, "npm test");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses quoted indented step keys and block run scalars", () => {
    const tmpFile = join(tmpdir(), `test-workflow-quoted-block-step-keys-${Date.now()}.yml`);
    const yaml = `
name: Quoted Block Step Keys
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Install and build
        "run": |
          npm ci
          npm run build
      - name: Test
        'run': >
          npm test
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0]?.steps.length, 2);
      assert.equal(estimate.jobs[0]?.steps[0]?.name, "Install and build");
      assert.equal(estimate.jobs[0]?.steps[0]?.run, "npm ci\nnpm run build");
      assert.equal(estimate.jobs[0]?.steps[1]?.name, "Test");
      assert.equal(estimate.jobs[0]?.steps[1]?.run, "npm test");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses a quoted job runner key", () => {
    const tmpFile = join(tmpdir(), `test-workflow-quoted-runs-on-${Date.now()}.yml`);
    const yaml = `
name: Quoted Runner Key Test
jobs:
  build:
    "runs-on": windows-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0]?.runner, "windows");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses a job runner key with whitespace before the colon", () => {
    const tmpFile = join(tmpdir(), `test-workflow-spaced-runs-on-${Date.now()}.yml`);
    const yaml = `
name: Spaced Runner Key Test
jobs:
  build:
    runs-on : macos-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0]?.runner, "macos");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses quoted job name keys with whitespace before the colon", () => {
    const cases = ["\"name\" : Compile", "'name' : Test"];

    for (const [index, nameLine] of cases.entries()) {
      const tmpFile = join(tmpdir(), `test-workflow-quoted-job-name-${Date.now()}-${index}.yml`);
      const yaml = `
name: Quoted Job Name Test
jobs:
  build:
    ${nameLine}
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
`;
      writeFileSync(tmpFile, yaml, "utf-8");

      try {
        const estimate = estimateWorkflow(tmpFile, 10);
        assert.equal(estimate.jobs[0]?.name, index === 0 ? "Compile" : "Test");
      } finally {
        unlinkSync(tmpFile);
      }
    }
  });

  it("parses a quoted top-level jobs key", () => {
    const tmpFile = join(tmpdir(), `test-workflow-quoted-jobs-${Date.now()}.yml`);
    const yaml = `
name: Quoted Jobs Test
"jobs":
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs.length, 1);
      assert.equal(estimate.jobs[0]?.id, "build");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses a quoted top-level workflow name", () => {
    const tmpFile = join(tmpdir(), `test-workflow-quoted-name-${Date.now()}.yml`);
    const yaml = [
      '"name": Quoted Workflow',
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: echo ok",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.workflowName, "Quoted Workflow");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes doubled apostrophes in single-quoted workflow names", () => {
    const tmpFile = join(tmpdir(), `test-workflow-escaped-apostrophe-${Date.now()}.yml`);
    const yaml = [
      "name: 'Release: O''Reilly'",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: echo ok",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.workflowName, "Release: O'Reilly");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes escaped double quotes without consuming escaped backslashes", () => {
    const tmpFile = join(tmpdir(), `test-workflow-escaped-double-quote-${Date.now()}.yml`);
    const yaml = [
      String.raw`name: "a\\\"b"`,
      "jobs:",
      "  build:",
      String.raw`    name: "a\\\"b"`,
      "    runs-on: ubuntu-latest",
      "    steps:",
      String.raw`      - name: "a\\\"b"`,
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.workflowName, 'a\\"b');
      assert.equal(estimate.jobs[0]?.name, 'a\\"b');
      assert.equal(estimate.jobs[0]?.steps[0]?.name, 'a\\"b');
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes escaped newlines in double-quoted workflow names", () => {
    const tmpFile = join(tmpdir(), `test-workflow-escaped-newline-${Date.now()}.yml`);
    const yaml = [
      'name: "Build\\nRelease"',
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      assert.equal(estimateWorkflow(tmpFile, 1).workflowName, "Build\nRelease");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes escaped tabs in double-quoted workflow names", () => {
    const tmpFile = join(tmpdir(), `test-workflow-escaped-tab-${Date.now()}.yml`);
    const yaml = [
      'name: "Build\\tRelease"',
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      assert.equal(estimateWorkflow(tmpFile, 1).workflowName, "Build\tRelease");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes backspace escapes in double-quoted workflow names", () => {
    const tmpFile = join(tmpdir(), `test-workflow-escaped-backspace-${Date.now()}.yml`);
    const yaml = [
      'name: "Build\\bRelease"',
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      assert.equal(estimateWorkflow(tmpFile, 1).workflowName, "Build\bRelease");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes unicode escapes in double-quoted run commands", () => {
    const tmpFile = join(tmpdir(), `test-workflow-unicode-run-${Date.now()}.yml`);
    const yaml = [
      "name: Unicode Run Escape",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      String.raw`    steps:
      - run: "npm\u0020test"`,
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const step = estimateWorkflow(tmpFile, 1).jobs[0]?.steps[0];
      assert.equal(step?.run, "npm test");
      assert.equal(step?.estimatedSecondsLow, 20);
      assert.equal(step?.estimatedSecondsHigh, 300);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes hexadecimal escapes in double-quoted run commands", () => {
    const tmpFile = join(tmpdir(), `test-workflow-escaped-hex-${Date.now()}.yml`);
    const yaml = [
      "name: Hex Escape",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      String.raw`    steps:
      - run: "npm\x20test"`,
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const step = estimateWorkflow(tmpFile, 1).jobs[0]?.steps[0];
      assert.equal(step?.run, "npm test");
      assert.equal(step?.estimatedSecondsLow, 20);
      assert.equal(step?.estimatedSecondsHigh, 300);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes escaped carriage returns in double-quoted workflow names", () => {
    const tmpFile = join(tmpdir(), `test-workflow-escaped-carriage-return-${Date.now()}.yml`);
    const yaml = [
      'name: "Build\\rRelease"',
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      assert.equal(estimateWorkflow(tmpFile, 1).workflowName, "Build\rRelease");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes form feed escapes in double-quoted workflow names", () => {
    const tmpFile = join(tmpdir(), `test-workflow-escaped-form-feed-${Date.now()}.yml`);
    writeFileSync(tmpFile, 'name: "Build\\fRelease"\njobs:\n  build:\n    runs-on: ubuntu-latest\n', "utf-8");

    try {
      assert.equal(estimateWorkflow(tmpFile, 1).workflowName, "Build\fRelease");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes the YAML next-line escape in double-quoted workflow names", () => {
    const tmpFile = join(tmpdir(), `test-workflow-next-line-escape-${Date.now()}.yml`);
    const yaml = [
      String.raw`name: "Build\NRelease"`,
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      assert.equal(estimateWorkflow(tmpFile, 1).workflowName, "Build\u0085Release");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes null escapes in double-quoted workflow names", () => {
    const tmpFile = join(tmpdir(), `test-workflow-escaped-null-${Date.now()}.yml`);
    const yaml = [
      String.raw`name: "Build\0Release"`,
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      assert.equal(estimateWorkflow(tmpFile, 1).workflowName, "Build\0Release");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes alert escapes in double-quoted workflow names", () => {
    const tmpFile = join(tmpdir(), `test-workflow-escaped-alert-${Date.now()}.yml`);
    const yaml = [
      String.raw`name: "Build\aRelease"`,
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      assert.equal(estimateWorkflow(tmpFile, 1).workflowName, "Build\u0007Release");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes escape characters in double-quoted workflow names", () => {
    const tmpFile = join(tmpdir(), `test-workflow-escape-name-${Date.now()}.yml`);
    writeFileSync(tmpFile, 'name: "Escape\\eName"\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps: []\n', "utf-8");
    try {
      assert.equal(estimateWorkflow(tmpFile, 10).workflowName, "Escape\u001bName");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes YAML line separator escapes in double-quoted workflow names", () => {
    const tmpFile = join(tmpdir(), `test-workflow-line-separator-${Date.now()}.yml`);
    const yaml = [
      String.raw`name: "Build\LRelease"`,
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      assert.equal(estimateWorkflow(tmpFile, 1).workflowName, "Build\u2028Release");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("decodes escaped slashes in double-quoted workflow names", () => {
    const tmpFile = join(tmpdir(), `test-workflow-escaped-slash-${Date.now()}.yml`);
    const yaml = [
      'name: "Build\\/Release"',
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      assert.equal(estimateWorkflow(tmpFile, 1).workflowName, "Build/Release");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses a quoted top-level jobs key with whitespace before the colon", () => {
    const tmpFile = join(tmpdir(), `test-workflow-spaced-jobs-key-${Date.now()}.yml`);
    const yaml = `
name: Spaced Jobs Key Test
"jobs" :
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs.length, 1);
      assert.equal(estimate.jobs[0]?.id, "build");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses a top-level workflow name with whitespace before the colon", () => {
    const tmpFile = join(tmpdir(), `test-workflow-spaced-name-${Date.now()}.yml`);
    const yaml = [
      "name : Spaced Workflow",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: echo ok",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.workflowName, "Spaced Workflow");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses quoted job identifiers", () => {
    const tmpFile = join(tmpdir(), `test-workflow-quoted-job-${Date.now()}.yml`);
    const yaml = `
name: Quoted Job Test
jobs:
  "build":
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs.length, 1);
      assert.equal(estimate.jobs[0]?.id, "build");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses a job identifier with whitespace before the colon", () => {
    const tmpFile = join(tmpdir(), `test-workflow-spaced-job-${Date.now()}.yml`);
    const yaml = `
name: Spaced Job Test
jobs:
  build :
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs.length, 1);
      assert.equal(estimate.jobs[0]?.id, "build");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses jobs when the key has a YAML comment", () => {
    const tmpFile = join(tmpdir(), `test-workflow-commented-jobs-${Date.now()}-${Math.random()}.yml`);
    const yaml = [
      "name: Commented jobs",
      "jobs: # the jobs block",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: echo ok",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs.length, 1);
      assert.equal(estimate.jobs[0]?.id, "build");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses a job when the job key has a YAML comment", () => {
    const tmpFile = join(tmpdir(), `test-workflow-commented-job-${Date.now()}-${Math.random()}.yml`);
    const yaml = [
      "name: Commented job",
      "jobs:",
      "  build: # the build job",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: echo ok",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs.length, 1);
      assert.equal(estimate.jobs[0]?.id, "build");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses steps when the steps key has a YAML comment", () => {
    const tmpFile = join(tmpdir(), `test-workflow-commented-steps-${Date.now()}-${Math.random()}.yml`);
    const yaml = [
      "name: Commented steps",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps: # the steps block",
      "      - run: echo ok",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs[0]?.steps.length, 1);
      assert.equal(estimate.jobs[0]?.steps[0]?.run, "echo ok");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses a quoted steps key", () => {
    const tmpFile = join(tmpdir(), `test-workflow-quoted-steps-${Date.now()}-${Math.random()}.yml`);
    const yaml = [
      "name: Quoted steps",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      '    "steps":',
      "      - run: npm test",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs[0]?.steps.length, 1);
      assert.equal(estimate.jobs[0]?.steps[0]?.run, "npm test");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses matrix blocks when strategy and matrix keys have YAML comments", () => {
    const tmpFile = join(tmpdir(), `test-workflow-commented-matrix-${Date.now()}-${Math.random()}.yml`);
    const yaml = [
      "name: Commented matrix",
      "jobs:",
      "  build:",
      "    strategy: # the strategy block",
      "      matrix: # the matrix block",
      "        os: [ubuntu-latest, macos-latest]",
      "    runs-on: \${{ matrix.os }}",
      "    steps:",
      "      - run: echo ok",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs[0]?.matrixCombinations, 2);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses a quoted strategy key", () => {
    const tmpFile = join(tmpdir(), `test-workflow-quoted-strategy-${Date.now()}.yml`);
    const yaml = [
      "name: Quoted strategy",
      "jobs:",
      "  build:",
      '    "strategy":',
      "      matrix:",
      "        os: [ubuntu-latest, macos-latest]",
      "    runs-on: \${{ matrix.os }}",
      "    steps:",
      "      - run: echo ok",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs[0]?.matrixCombinations, 2);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses matrix dimensions with inline YAML comments", () => {
    const tmpFile = join(tmpdir(), `test-workflow-matrix-dimension-comment-${Date.now()}.yml`);
    const yaml = `
name: Matrix Dimension Comment Test
jobs:
  build:
    strategy:
      matrix:
        os: # supported platforms
          - ubuntu-latest
          - macos-latest
    runs-on: \${{ matrix.os }}
    steps:
      - run: echo ok
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const job = estimateWorkflow(tmpFile, 10).jobs[0];
      assert.deepEqual(job.matrix[0]?.values, ["ubuntu-latest", "macos-latest"]);
      assert.equal(job.matrixCombinations, 2);
      assert.equal(job.runner, "macos");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses quoted matrix keys with spacing and comments", () => {
    for (const [index, matrixKey] of [
      '"matrix":',
      "'matrix'  :",
      "matrix : # the matrix block",
    ].entries()) {
      const tmpFile = join(tmpdir(), `test-workflow-quoted-matrix-${Date.now()}-${index}.yml`);
      const yaml = [
        "name: Quoted matrix",
        "jobs:",
        "  build:",
        "    strategy:",
        `      ${matrixKey}`,
        "        node: [18, 20]",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: echo ok",
      ].join("\n");
      writeFileSync(tmpFile, yaml, "utf-8");

      try {
        const estimate = estimateWorkflow(tmpFile, 1);
        assert.equal(estimate.jobs[0]?.matrixCombinations, 2);
      } finally {
        unlinkSync(tmpFile);
      }
    }
  });

  it("preserves hashes inside quoted workflow and job names", () => {
    const tmpFile = join(tmpdir(), `test-workflow-quoted-names-${Date.now()}.yml`);
    const yaml = [
      'name: "Build #1"',
      "jobs:",
      "  build:",
      '    name: "Job #1"',
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: echo ok",
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.workflowName, "Build #1");
      assert.equal(estimate.jobs[0]?.name, "Job #1");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("preserves hashes inside quoted step commands", () => {
    const tmpFile = join(tmpdir(), `test-workflow-quoted-hash-${Date.now()}.yml`);
    const yaml = [
      "name: Quoted Hash",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: Show hash",
      '        run: echo "hello # world"',
    ].join("\n");
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      assert.equal(estimateWorkflow(tmpFile, 10).jobs[0]?.steps[0]?.run, 'echo "hello # world"');
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("preserves hashes inside quoted runner labels", () => {
    const tmpFile = join(tmpdir(), `test-workflow-runner-hash-${Date.now()}.yml`);
    const yaml = `
name: Hash Runner Test
jobs:
  build:
    runs-on: "self-hosted #gpu"
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0]?.runnerLabel, "self-hosted #gpu");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("removes YAML quotes from inline run commands", () => {
    const tmpFile = join(tmpdir(), `test-workflow-inline-quoted-run-${Date.now()}.yml`);
    const yaml = `
name: Inline Quoted Run Test
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: 'echo "hello"'
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs[0]?.steps[0]?.run, 'echo "hello"');
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses job fields when the workflow uses four-space indentation", () => {
    const tmpFile = join(tmpdir(), `test-workflow-four-space-${Date.now()}.yml`);
    const yaml = `
name: Four Space Workflow
jobs:
    build:
      runs-on: windows-latest
      steps:
        - uses: actions/checkout@v4
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 10);
      assert.equal(estimate.jobs[0]?.runner, "windows");
      assert.equal(estimate.jobs[0]?.steps.length, 1);
      assert.equal(estimate.jobs[0]?.steps[0]?.uses, "actions/checkout@v4");
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses block-sequence runs-on labels", () => {
    const tmpFile = join(tmpdir(), `test-workflow-block-runs-on-${Date.now()}.yml`);
    const yaml = `
name: Block Runs On Test
jobs:
  build:
    runs-on:
      - windows-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs[0]?.runner, "windows");
      assert.equal(estimate.jobs[0]?.runnerLabel, "windows-latest");
      assert.equal(estimate.jobs[0]?.estimatedCostUsd, 0.01);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses indentless block-sequence runs-on labels without consuming job fields", () => {
    const tmpFile = join(tmpdir(), `test-workflow-indentless-runs-on-${Date.now()}.yml`);
    const yaml = `
name: Indentless Runs On Test
jobs:
  build:
    runs-on:
    - windows-latest
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs[0]?.runner, "windows");
      assert.equal(estimate.jobs[0]?.runnerLabel, "windows-latest");
      assert.equal(estimate.jobs[0]?.steps.length, 1);
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it("parses inline runs-on label sequences", () => {
    const tmpFile = join(tmpdir(), `test-workflow-inline-runs-on-${Date.now()}.yml`);
    const yaml = `
name: Inline Runs On Test
jobs:
  build:
    runs-on: [windows-latest]
    steps:
      - run: echo hello
`;
    writeFileSync(tmpFile, yaml, "utf-8");

    try {
      const estimate = estimateWorkflow(tmpFile, 1);
      assert.equal(estimate.jobs[0]?.runner, "windows");
      assert.equal(estimate.jobs[0]?.runnerLabel, "windows-latest");
    } finally {
      unlinkSync(tmpFile);
    }
  });
});
