import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTriggers, cronRunsPerDay, estimateRunsPerDay } from "./triggers.js";

/**
 * Cost per run was multiplied by a flat pushes-per-day for every workflow, so a
 * weekly cron was billed as if it fired ten times a day. On a real repository
 * that reported $98.40/month against a true figure of about two dollars.
 */

test("cron frequency is right for the common shapes", () => {
  assert.equal(cronRunsPerDay("0 3 * * *"), 1);          // daily
  assert.equal(cronRunsPerDay("0 * * * *"), 24);         // hourly
  assert.equal(cronRunsPerDay("*/15 * * * *"), 96);      // every 15 minutes
  assert.equal(cronRunsPerDay("5/10 * * * *"), 144);    // from minute 5, every 10 minutes
  assert.equal(Math.round(cronRunsPerDay("0 8 * * 1") * 1000) / 1000, 0.143); // weekly
  assert.ok(cronRunsPerDay("0 9 1 * *") < 0.04);         // monthly
  assert.equal(Math.round(cronRunsPerDay("30 2 * * 1-5") * 1000) / 1000, 0.714); // weekdays
});

test("a full-range day-of-month step keeps the weekday restriction", () => {
  assert.equal(cronRunsPerDay("0 0 */1 * 1"), 1 / 7);
  assert.equal(cronRunsPerDay("0 0 1 * */1"), 12 / 365.2425);
});

test("cron day-of-week value 7 is treated as Sunday", () => {
  assert.equal(cronRunsPerDay("0 8 * * 7"), 1 / 7);
});

test("cron accepts named months and weekdays", () => {
  assert.equal(cronRunsPerDay("0 8 * * MON-FRI"), 5 / 7);
  assert.equal(cronRunsPerDay("0 8 * JAN-MAR *"), 90.2425 / 365.2425);
});

test("cron named weekday ranges can end with Sunday", () => {
  assert.equal(cronRunsPerDay("0 8 * * MON-SUN"), 1);
});

test("a malformed cron contributes nothing rather than guessing", () => {
  assert.equal(cronRunsPerDay("not a cron"), 0);
  assert.equal(cronRunsPerDay("0 3 * *"), 0);
});

test("an out-of-range cron field contributes nothing rather than being clipped", () => {
  assert.equal(cronRunsPerDay("0 3 1-32 * *"), 0);
  assert.equal(cronRunsPerDay("0 3 1-32 * 1"), 0);
  assert.equal(cronRunsPerDay("0 3 1 * 1-8"), 0);
});

test("cron steps larger than their field range still match the field start", () => {
  assert.equal(cronRunsPerDay("*/60 * * * *"), 24);
  assert.equal(cronRunsPerDay("0 */24 * * *"), 1);
});

test("an impossible day of month contributes no runs", () => {
  assert.equal(cronRunsPerDay("0 0 31 2 *"), 0);
  assert.equal(
    cronRunsPerDay("0 0 30 2,4 *"),
    400 / 146097
  );
  assert.equal(
    cronRunsPerDay("0 0 29-31 2 *"),
    97 / 146097
  );
});

test("restricted day-of-month and weekday fields use cron union semantics", () => {
  // Each result is the exact number of matching dates in the Gregorian
  // 400-year cycle, represented as runs per day.
  assert.equal(
    Math.round(cronRunsPerDay("0 0 1 1 1") * 146097),
    2114
  );
  assert.equal(
    Math.round(cronRunsPerDay("0 0 1 2,4 1") * 146097),
    4015
  );
  assert.equal(
    Math.round(cronRunsPerDay("0 0 1,15 1-3 1-2") * 146097),
    12029
  );
  assert.equal(
    Math.round(cronRunsPerDay("0 0 31 2 1") * 146097),
    1615
  );
});

test("restricted month and weekday fields count calendar dates", () => {
  // February has a different number of Mondays depending on the year, so
  // multiplying the independent month and weekday averages overestimates it.
  assert.equal(
    Math.round(cronRunsPerDay("0 0 * 2 1") * 146097),
    1615
  );
});

test("month-only schedules account for the selected months' day counts", () => {
  assert.equal(
    cronRunsPerDay("0 0 * 2 *"),
    28.2425 / 365.2425
  );
  assert.equal(
    cronRunsPerDay("0 0 * JAN-MAR *"),
    90.2425 / 365.2425
  );
});

test("all three on: forms parse", () => {
  assert.deepEqual(parseTriggers("on: push\njobs:\n  a:\n").names, ["push"]);
  assert.deepEqual(
    parseTriggers("on: [push, pull_request]\njobs:\n  a:\n").names,
    ["push", "pull_request"]
  );
  const block = ["on:", "  push:", "    branches: [main]", "  workflow_dispatch:", "jobs:"].join("\n");
  assert.deepEqual(parseTriggers(block).names, ["push", "workflow_dispatch"]);
});

test("a null on value does not become a trigger named null", () => {
  const triggers = parseTriggers("on: null\njobs:\n  a:\n");
  assert.deepEqual(triggers.names, []);
  assert.equal(triggers.manualOnly, false);
});

test("an empty quoted on value does not become an empty trigger name", () => {
  const triggers = parseTriggers('on: ""\njobs:\n  a:\n');
  assert.deepEqual(triggers.names, []);
  assert.equal(triggers.manualOnly, false);
});

test("multiline flow trigger sequences parse", () => {
  const workflow = [
    "on: [",
    "  push,",
    "  workflow_dispatch",
    "]",
    "jobs:",
    "  a:",
  ].join("\n");
  const triggers = parseTriggers(workflow);
  assert.deepEqual(triggers.names, ["push", "workflow_dispatch"]);
  assert.equal(triggers.hasPushLike, true);
});

test("inline trigger lists do not report duplicate triggers", () => {
  assert.deepEqual(
    parseTriggers("on: [push, push, workflow_dispatch]\njobs:\n  a:\n").names,
    ["push", "workflow_dispatch"]
  );
});

test("flow trigger mappings do not report duplicate triggers", () => {
  assert.deepEqual(
    parseTriggers("on: { push: {}, push: {}, workflow_dispatch: {} }\njobs:\n  a:\n").names,
    ["push", "workflow_dispatch"]
  );
});

test("block sequence trigger lists parse", () => {
  const triggers = parseTriggers(
    "on:\n  - push\n  - workflow_dispatch\njobs:\n  a:\n"
  );
  assert.deepEqual(triggers.names, ["push", "workflow_dispatch"]);
  assert.equal(triggers.hasPushLike, true);
  assert.equal(triggers.manualOnly, false);
});

test("indentless block sequence trigger lists parse", () => {
  const triggers = parseTriggers(
    "on:\n- push\n- workflow_dispatch\njobs:\n  a:\n"
  );
  assert.deepEqual(triggers.names, ["push", "workflow_dispatch"]);
  assert.equal(triggers.hasPushLike, true);
  assert.equal(triggers.manualOnly, false);
});

test("flow-style trigger mappings parse their top-level keys", () => {
  const triggers = parseTriggers(
    "on: { push: {}, workflow_dispatch: {} }\njobs:\n  a:\n"
  );
  assert.deepEqual(triggers.names, ["push", "workflow_dispatch"]);
  assert.equal(triggers.hasPushLike, true);
  assert.equal(triggers.manualOnly, false);
});

test("flow trigger mappings close quoted values after escaped backslashes", () => {
  const triggers = parseTriggers(
    String.raw`on: { workflow_dispatch: { inputs: { note: "ends with \\" } }, push: {} }`
  );
  assert.deepEqual(triggers.names, ["workflow_dispatch", "push"]);
  assert.equal(triggers.hasPushLike, true);
});

test("single-quoted flow values close after a literal trailing backslash", () => {
  const triggers = parseTriggers([
    "on: {",
    "  workflow_dispatch: { inputs: { note: 'ends with \\'",
    "  } },",
    "  push: {}",
    "}",
  ].join("\n"));
  assert.deepEqual(triggers.names, ["workflow_dispatch", "push"]);
});

test("multiline quoted flow values do not close mappings on quoted braces", () => {
  const triggers = parseTriggers([
    'on: { workflow_dispatch: { inputs: { note: "first line',
    '  } second line" } },',
    '  push: {}',
    '}',
  ].join("\n"));
  assert.deepEqual(triggers.names, ["workflow_dispatch", "push"]);
});

test("multiline quoted flow values keep hash-prefixed continuation lines", () => {
  const triggers = parseTriggers([
    "on: { workflow_dispatch: { inputs: { note: \"first line",
    '  # still part of the quoted value" } },',
    "  push: {}",
    "}",
  ].join("\n"));
  assert.deepEqual(triggers.names, ["workflow_dispatch", "push"]);
});

test("flow-style trigger mappings collect nested schedule crons", () => {
  const triggers = parseTriggers(
    "on: { schedule: [{ cron: '0 8 * * 1' }] }\njobs:\n  a:\n"
  );
  assert.deepEqual(triggers.names, ["schedule"]);
  assert.deepEqual(triggers.crons, ["0 8 * * 1"]);
  assert.equal(estimateRunsPerDay(triggers, 10).runsPerDay, 1 / 7);
});

test("multiline schedule flow mappings collect cron properties", () => {
  const triggers = parseTriggers([
    "on:",
    "  schedule:",
    "    - {",
    "        name: weekly,",
    "        cron: '0 8 * * 1'",
    "      }",
    "jobs:",
    "  a:",
  ].join("\n"));
  assert.deepEqual(triggers.crons, ["0 8 * * 1"]);
  assert.equal(estimateRunsPerDay(triggers, 10).runsPerDay, 1 / 7);
});

test("multiline schedule mappings keep quoted braces inside values", () => {
  const triggers = parseTriggers([
    "on:",
    "  schedule:",
    "    - {",
    '        name: "first line',
    '          } second line",',
    "        cron: '0 8 * * 1'",
    "      }",
    "jobs:",
  ].join("\n"));
  assert.deepEqual(triggers.crons, ["0 8 * * 1"]);
});

test("flow-style trigger mappings ignore cron-like text outside schedule entries", () => {
  const triggers = parseTriggers(
    "on: { schedule: [{ cron: '0 8 * * 1' }], workflow_dispatch: { inputs: { note: { description: \"See cron: '0 0 * * *'\" } } } }\njobs:\n  a:\n"
  );
  assert.deepEqual(triggers.names, ["schedule", "workflow_dispatch"]);
  assert.deepEqual(triggers.crons, ["0 8 * * 1"]);
});

test("multiline flow-style trigger mappings parse their top-level keys", () => {
  const triggers = parseTriggers(
    "on: {\n  push: {},\n  workflow_dispatch: {}\n}\njobs:\n  a:\n"
  );
  assert.deepEqual(triggers.names, ["push", "workflow_dispatch"]);
  assert.equal(triggers.hasPushLike, true);
  assert.equal(triggers.manualOnly, false);
});

test("multiline flow trigger mappings do not report duplicate triggers", () => {
  assert.deepEqual(
    parseTriggers("on: {\n  push: {},\n  push: {},\n  workflow_dispatch: {}\n}\njobs:\n  a:\n").names,
    ["push", "workflow_dispatch"]
  );
});

test("nested keys are not mistaken for triggers", () => {
  const wf = ["on:", "  push:", "    branches:", "      - main", "    paths:", "      - src/**", "jobs:"].join("\n");
  const t = parseTriggers(wf);
  assert.deepEqual(t.names, ["push"]);
  assert.ok(!t.names.includes("branches"));
  assert.ok(!t.names.includes("paths"));
});

test("quoted on: keys parse, since YAML reads bare on as boolean true", () => {
  assert.deepEqual(parseTriggers('"on": push\njobs:\n').names, ["push"]);
  assert.deepEqual(parseTriggers("'on': push\njobs:\n").names, ["push"]);
});

test("a literal true key is not treated as the on key", () => {
  const triggers = parseTriggers("true: push\njobs:\n  build:\n");
  assert.deepEqual(triggers.names, []);
  assert.equal(triggers.hasPushLike, false);
});

test("quoted on keys allow whitespace before the colon", () => {
  assert.deepEqual(parseTriggers('"on" : push\njobs:\n').names, ["push"]);
});

test("a UTF-8 BOM does not hide the top-level on key", () => {
  const triggers = parseTriggers("\uFEFFon: push\njobs:\n  a:\n");
  assert.deepEqual(triggers.names, ["push"]);
  assert.equal(triggers.hasPushLike, true);
});

test("quoted trigger keys parse inside the on: mapping", () => {
  const workflow = ['on:', '  "push":', 'jobs:'].join("\n");
  const triggers = parseTriggers(workflow);
  assert.deepEqual(triggers.names, ["push"]);
  assert.equal(triggers.hasPushLike, true);
});

test("trigger keys allow whitespace before the colon", () => {
  const workflow = ['on:', '  "push" :', '  workflow_dispatch :', 'jobs:'].join("\n");
  assert.deepEqual(parseTriggers(workflow).names, ["push", "workflow_dispatch"]);
});

test("schedule crons are collected", () => {
  const wf = ["on:", "  schedule:", "    - cron: '0 8 * * 1'", "    - cron: \"0 20 * * 5\"", "jobs:"].join("\n");
  assert.deepEqual(parseTriggers(wf).crons, ["0 8 * * 1", "0 20 * * 5"]);
});

test("folded workflow event names retain manual trigger semantics", () => {
  const result = parseTriggers("on: >-\n  workflow_dispatch\njobs:\n");
  assert.deepEqual(result.names, ["workflow_dispatch"]);
  assert.equal(result.manualOnly, true);
});

test("scheduled YAML block scalars retain their cron expressions", () => {
  const workflow = [
    "on:",
    "  schedule:",
    "    - cron: >-",
    "        0 8 *",
    "        * 1",
    "    - cron: |2-",
    "        0 20 * * 5",
    "  push:",
    "jobs:",
  ].join("\n");
  const result = parseTriggers(workflow);
  assert.deepEqual(result.names, ["schedule", "push"]);
  assert.deepEqual(result.crons, ["0 8 * * 1", "0 20 * * 5"]);
  for (const cron of result.crons) assert.equal(cronRunsPerDay(cron), 1 / 7);
});

test("scheduled block scalar whitespace follows folded, literal, and chomping rules", () => {
  const cases: Array<[string, string[], string]> = [
    [">-", ["        0 8 *", "", "        * 1"], "0 8 *\n* 1"],
    [">-", ["        0 8 *", "", "          * 1"], "0 8 *\n\n  * 1"],
    [">-", ["", "        0 8 *", "        * 1"], "\n0 8 * * 1"],
    [">", ["        0 8 *", "        * 1", ""], "0 8 * * 1\n"],
    [">+", ["        0 8 *", "        * 1", ""], "0 8 * * 1\n\n"],
    ["|2-", ["        0 8 *", "        * 1"], "0 8 *\n* 1"],
    ["|2-", ["          0 8 *", "", "        * 1"], "  0 8 *\n\n* 1"],
    [">-", ["        0 8 *", "          ", "        * 1"], "0 8 *\n  \n* 1"],
  ];
  for (const [marker, lines, expected] of cases) {
    const workflow = ["on:", "  schedule:", "    - cron: " + marker, ...lines, "  push:", "jobs:"].join("\n");
    const result = parseTriggers(workflow);
    assert.deepEqual(result.names, ["schedule", "push"]);
    assert.deepEqual(result.crons, [expected]);
    assert.equal(cronRunsPerDay(result.crons[0]), 1 / 7);
  }
});


test("flow-mapping schedule items are collected", () => {
  const workflow = [
    "on:",
    "  schedule:",
    "    - { cron: '0 8 * * 1' }",
    "jobs:",
  ].join("\n");
  const triggers = parseTriggers(workflow);
  assert.deepEqual(triggers.crons, ["0 8 * * 1"]);
  assert.equal(estimateRunsPerDay(triggers, 10).runsPerDay, 1 / 7);
});

test("inline schedule sequences under the on mapping are collected", () => {
  const workflow = [
    "on:",
    "  schedule: [{ cron: '0 8 * * 1' }]",
    "jobs:",
  ].join("\n");
  const triggers = parseTriggers(workflow);
  assert.deepEqual(triggers.crons, ["0 8 * * 1"]);
  assert.equal(estimateRunsPerDay(triggers, 10).runsPerDay, 1 / 7);
});

test("multiline schedule sequences under the on mapping are collected", () => {
  const workflow = [
    "on:",
    "  schedule: [",
    "    { cron: '0 8 * * 1' },",
    "    { cron: '0 20 * * 5' }",
    "  ]",
    "jobs:",
  ].join("\n");
  const triggers = parseTriggers(workflow);
  assert.deepEqual(triggers.crons, ["0 8 * * 1", "0 20 * * 5"]);
});

test("indentless schedule sequences are collected", () => {
  const workflow = [
    "on:",
    "  schedule:",
    "  - cron: '0 8 * * 1'",
    "jobs:",
  ].join("\n");
  const triggers = parseTriggers(workflow);
  assert.deepEqual(triggers.crons, ["0 8 * * 1"]);
  assert.equal(estimateRunsPerDay(triggers, 10).runsPerDay, 1 / 7);
});

test("nested cron keys under non-schedule triggers are ignored", () => {
  const workflow = [
    "on:",
    "  workflow_dispatch:",
    "    inputs:",
    "      examples:",
    "        - cron: '0 8 * * 1'",
    "jobs:",
  ].join("\n");
  assert.deepEqual(parseTriggers(workflow).crons, []);
});

test("quoted cron keys are collected", () => {
  const wf = ["on:", "  schedule:", "    - \"cron\": '0 8 * * 1'", "jobs:"].join("\n");
  const triggers = parseTriggers(wf);
  assert.deepEqual(triggers.crons, ["0 8 * * 1"]);
  assert.equal(estimateRunsPerDay(triggers, 10).runsPerDay, 1 / 7);
});

test("hashes inside quoted cron values are not treated as comments", () => {
  const workflow = [
    "on:",
    "  schedule:",
    '    - cron: "0 8 * * 1 # invalid"',
    "jobs:",
  ].join("\n");
  const triggers = parseTriggers(workflow);
  assert.deepEqual(triggers.crons, ["0 8 * * 1 # invalid"]);
  assert.equal(estimateRunsPerDay(triggers, 10).runsPerDay, 0);
});

test("pushes per day applies only to push-like triggers", () => {
  const scheduled = parseTriggers(["on:", "  schedule:", "    - cron: '0 8 * * 1'", "jobs:"].join("\n"));
  const e = estimateRunsPerDay(scheduled, 10);
  assert.ok(e.runsPerDay < 0.2, "a weekly cron must not inherit the push rate");
  assert.match(e.basis, /schedule/);

  const pushed = parseTriggers("on: push\njobs:\n");
  assert.equal(estimateRunsPerDay(pushed, 10).runsPerDay, 10);
});

test("negative push rates do not produce negative workflow frequency", () => {
  const pushed = parseTriggers("on: push\njobs:\n  a:\n");
  const estimate = estimateRunsPerDay(pushed, -2);
  assert.equal(estimate.runsPerDay, 0);
  assert.equal(estimate.basis, "no known cadence");
});

test("non-finite push rates do not produce invalid workflow frequency", () => {
  const pushed = parseTriggers("on: push\njobs:\n  a:\n");
  const estimate = estimateRunsPerDay(pushed, Number.NaN);
  assert.equal(estimate.runsPerDay, 0);
  assert.equal(estimate.basis, "no known cadence");
});

test("unsafe push rates do not produce imprecise workflow frequency", () => {
  const pushed = parseTriggers("on: push\njobs:\n  a:\n");
  const estimate = estimateRunsPerDay(pushed, Number.MAX_SAFE_INTEGER + 1);
  assert.equal(estimate.runsPerDay, 0);
  assert.equal(estimate.basis, "no known cadence");
});

test("a scheduled workflow cannot overflow a safe maximum push rate", () => {
  const triggers = parseTriggers([
    "on:",
    "  push:",
    "  schedule:",
    "    - cron: '0 0 * * *'",
    "jobs:",
  ].join("\n"));
  const estimate = estimateRunsPerDay(triggers, Number.MAX_SAFE_INTEGER);
  assert.equal(estimate.runsPerDay, Number.MAX_SAFE_INTEGER);
  assert.equal(Number.isSafeInteger(estimate.runsPerDay), true);
});

test("fractional push rates do not produce fractional trigger counts", () => {
  const pushed = parseTriggers("on: push\njobs:\n  a:\n");
  const estimate = estimateRunsPerDay(pushed, 1.5);
  assert.equal(estimate.runsPerDay, 0);
  assert.equal(estimate.basis, "no known cadence");
});

test("push and schedule together are added", () => {
  const wf = ["on:", "  push:", "  schedule:", "    - cron: '0 3 * * *'", "jobs:"].join("\n");
  assert.equal(estimateRunsPerDay(parseTriggers(wf), 10).runsPerDay, 11);
});

test("a manual-only workflow reports no cadence rather than inventing one", () => {
  const wf = ["on:", "  workflow_dispatch:", "jobs:"].join("\n");
  const t = parseTriggers(wf);
  assert.equal(t.manualOnly, true);
  const e = estimateRunsPerDay(t, 10);
  assert.equal(e.runsPerDay, 0);
  assert.match(e.basis, /manual/);
});

test("rare valid schedules do not report a zero cadence", () => {
  const triggers = parseTriggers([
    "on:",
    "  schedule:",
    "    - cron: '0 0 29 2 *'",
    "jobs:",
  ].join("\n"));
  const estimate = estimateRunsPerDay(triggers, 10);
  assert.ok(estimate.runsPerDay > 0);
  assert.match(estimate.basis, /year/);
  assert.doesNotMatch(estimate.basis, /0\/month/);
});

test("parsing one workflow does not affect the next", () => {
  const nested = ["on:", "  push:", "    branches: [main]", "jobs:"].join("\n");
  parseTriggers(nested);
  const simple = ["on:", "  schedule:", "    - cron: '0 3 * * *'", "jobs:"].join("\n");
  assert.deepEqual(parseTriggers(simple).names, ["schedule"]);
});
