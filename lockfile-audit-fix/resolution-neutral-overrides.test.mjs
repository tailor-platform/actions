import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOverrideTrialLimit, pruneResolutionNeutralOverrides, workspaceRangeCandidates } from "./lockfile-audit-fix.mjs";

test("only simple range candidates are trialed, and opt-outs and controls stay", () => {
  const baseline = [
    "overrides:",
    '  "@scope/stale@>=5.0.5 <5.0.8": "5.1.2"',
    "  # keep-override: security policy",
    "  # Another note",
    "  retained@>=1.0.0 <1.0.3: 1.0.4",
    "  minimatch@<11.0.1: 11.0.10",
    "  shim@>=1.0.0 <2.0.0: '-'",
    "  wrapper>nested@>=1.0.0 <2.0.0: 2.0.1",
    "",
  ].join("\n");
  const stale = "@scope/stale@>=5.0.5 <5.0.8";
  assert.deepEqual(workspaceRangeCandidates(baseline).keys, [stale, "minimatch@<11.0.1"]);
  assert.equal(workspaceRangeCandidates(baseline, new Set([stale])).text,
    baseline.replace('  "@scope/stale@>=5.0.5 <5.0.8": "5.1.2"\n', ""));
  const foo = "foo@>=1.0.0 <1.0.3";
  assert.equal(workspaceRangeCandidates("overrides:\n  " + foo + ": 1.0.4\n", new Set([foo])).text,
    "overrides: {}\n");
  assert.deepEqual(workspaceRangeCandidates("overrides:\n  " + foo + ": 1.0.4\n  ? something\n").keys, []);
});

test("candidates include the one-sided ranges and caret targets that pnpm audit --fix writes", () => {
  const text = [
    "overrides:",
    "  minimatch@<3.1.4: ^3.1.4",
    "  a@<=1.2.3: ~1.2.4",
    "  b@>=1.0.0: 2.0.0",
    "  c@>1.0.0 <2.0.0: 2.0.1",
    "  d@<1.0.0: '>=1.0.0'",
    "  e@^1.0.0: 1.0.1",
    "  f: 1.0.1",
    "  g@<1.0.0: npm:h@1.0.0",
    "",
  ].join("\n");
  assert.deepEqual(workspaceRangeCandidates(text).keys, ["minimatch@<3.1.4", "a@<=1.2.3", "b@>=1.0.0"]);
});

test("checks every lockfile and rolls back a dependency change or failed regeneration without losing a prior removal", (t) => {
  const root = mkdtempSync(join(tmpdir(), "neutral-override-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspacePath = join(root, "pnpm-workspace.yaml");
  const primary = join(root, "pnpm-lock.yaml");
  const secondary = join(root, "child-pnpm-lock.yaml");
  const manifest = join(root, "package.json");
  const paths = [workspacePath, primary, secondary, manifest];
  const keys = ["stale", "active", "failed"].map((name) => name + "@>=1.0.0 <1.0.3");
  const baselineWorkspace = "overrides:\n" + keys.map((key) => "  " + key + ": 1.0.4\n").join("");
  const v9 = "lockfileVersion: '9.0'\noverrides:\n  stale@>=1.0.0 <1.0.3: 1.0.4\n  active@>=1.0.0 <1.0.3: 1.0.4\npackages:\n  lock@1.0.0:\n    resolution: {integrity: original}\n";
  const v13 = JSON.stringify({lockfileVersion: "9.0", settings: {overrides: {[keys[0]]:"1.0.4"}}, packages: {"lock@1.0.0": {resolution:{integrity:"original"}}}}, null, "\t");
  for (const [path, text] of [[workspacePath,baselineWorkspace],[primary,v9],[secondary,v13],[manifest,"{}"]]) writeFileSync(path,text);
  const snapshot = () => {
    const files = Object.fromEntries(paths.map((path) => [path, readFileSync(path,"utf8")]));
    return { files, workspace: files[workspacePath] };
  };
  const restore = ({ files }) => {
    for (const [path, text] of Object.entries(files)) writeFileSync(path,text);
  };
  let trials = 0;
  const removed = pruneResolutionNeutralOverrides({
    workspacePath, trackedLockfilePaths: [primary,secondary], snapshot, restore,
    log: () => {},
    regenerate: () => {
      trials++;
      const current = snapshot().workspace;
      writeFileSync(primary,v9.replace("  stale@>=1.0.0 <1.0.3: 1.0.4\n",""));
      writeFileSync(secondary,v13.replace('"' + keys[0] + '": "1.0.4"',""));
      if (!current.includes(keys[1])) writeFileSync(secondary,v13.replace("original","different"));
      if (!current.includes(keys[2])) {
        writeFileSync(manifest,'{"unexpected":true}');
        throw new Error("simulated resolution failure");
      }
    },
  });
  assert.deepEqual(removed,[keys[0]]);
  assert.equal(trials, 3);
  assert.equal(snapshot().workspace,baselineWorkspace.replace("  " + keys[0] + ": 1.0.4\n",""));
  assert.equal(snapshot().files[manifest],"{}");
  assert.match(snapshot().files[secondary],/original/);
});


function runBatchFixture(t, { count, active = new Set(), workflowRunNumber, maxTrials }) {
  const root = mkdtempSync(join(tmpdir(), "neutral-override-batch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspacePath = join(root, "pnpm-workspace.yaml");
  const lockfile = join(root, "pnpm-lock.yaml");
  const keys = Array.from({ length: count }, (_, i) => `pkg${String(i).padStart(2, "0")}@>=1.0.0 <1.0.3`);
  const lines = keys.map((key) => `  ${key}: 1.0.4\n`);
  writeFileSync(workspacePath, "overrides:\n" + lines.join(""));
  const graph = "packages:\n  lock@1.0.0:\n    resolution: {integrity: original}\n";
  writeFileSync(lockfile, "lockfileVersion: '9.0'\n" + graph);
  let trials = 0;
  const logs = [];
  const attempted = [];
  const removed = pruneResolutionNeutralOverrides({
    workspacePath, trackedLockfilePaths: [lockfile], workflowRunNumber, maxTrials,
    snapshot: () => {
      const workspace = readFileSync(workspacePath, "utf8");
      return { workspace, files: { [workspacePath]: workspace, [lockfile]: readFileSync(lockfile, "utf8") } };
    },
    restore: ({ files }) => {
      for (const [path, text] of Object.entries(files)) writeFileSync(path, text);
    },
    regenerate: () => {
      trials++;
      const current = readFileSync(workspacePath, "utf8");
      attempted.push(keys.filter((_, i) => !current.includes(lines[i])));
      const diverges = [...active].some((i) => !current.includes(lines[i]));
      writeFileSync(lockfile, "lockfileVersion: '9.0'\n" + (diverges ? graph.replace("original", "changed") : graph));
    },
    log: (message) => logs.push(message),
  });
  assert.equal(readFileSync(lockfile, "utf8"), "lockfileVersion: '9.0'\n" + graph);
  return { keys, trials, removed, logs, attempted, workspace: readFileSync(workspacePath, "utf8") };
}

test("tries candidates one at a time and removes the one or two that are neutral", (t) => {
  const active = new Set(Array.from({ length: 20 }, (_, i) => i).filter((i) => i !== 3 && i !== 5));
  const { keys, trials, removed, attempted, workspace } = runBatchFixture(t, { count: 20, active });
  assert.equal(attempted[0].length, 1);
  assert.deepEqual(removed, [keys[3], keys[5]]);
  assert.equal(trials, 8);
  assert.ok(keys.every((key, i) => (i === 3 || i === 5) !== workspace.includes(key)));
});

test("reports the candidates it did not reach this run", (t) => {
  const { trials, logs } = runBatchFixture(t, { count: 20, active: new Set(Array.from({ length: 20 }, (_, i) => i)) });
  assert.equal(trials, 8);
  assert.match(logs.join("\n"), /12 left unverified/);
});

test("fewer candidates than the budget are all tried once", (t) => {
  const { keys, trials, removed } = runBatchFixture(t, { count: 3, active: new Set([1]) });
  assert.equal(trials, 3);
  assert.deepEqual(removed, [keys[0], keys[2]]);
});

test("the window of eight rotates with the workflow run number and wraps around", (t) => {
  const count = 20;
  const active = new Set(Array.from({ length: count }, (_, i) => i));
  const windows = [1, 2, 3, 4].map((run) => {
    const result = runBatchFixture(t, { count, active, workflowRunNumber: String(run) });
    return result.attempted.map((group) => result.keys.indexOf(group[0]));
  });
  assert.deepEqual(windows, [
    [0, 1, 2, 3, 4, 5, 6, 7],
    [8, 9, 10, 11, 12, 13, 14, 15],
    [16, 17, 18, 19, 0, 1, 2, 3],
    [4, 5, 6, 7, 8, 9, 10, 11],
  ]);
});

test("a neutral candidate outside the first window is removed on the run that reaches it", (t) => {
  const active = new Set(Array.from({ length: 20 }, (_, i) => i).filter((i) => i !== 13));
  const early = runBatchFixture(t, { count: 20, active, workflowRunNumber: "1" });
  const later = runBatchFixture(t, { count: 20, active, workflowRunNumber: "2" });
  assert.deepEqual(early.removed, []);
  assert.deepEqual(later.removed, [later.keys[13]]);
});

test("consecutive runs reach every candidate, wrapping past the end", (t) => {
  const count = 20;
  for (const neutral of [0, 7, 8, 15, 16, 19]) {
    const active = new Set(Array.from({ length: count }, (_, i) => i).filter((i) => i !== neutral));
    const removed = [1, 2, 3].flatMap((run) =>
      runBatchFixture(t, { count, active, workflowRunNumber: String(run) }).removed);
    assert.deepEqual([...new Set(removed)].length, 1, `candidate ${neutral}`);
  }
});

test("a rerun of the same workflow run number tries and removes exactly the same entries", (t) => {
  const active = new Set(Array.from({ length: 20 }, (_, i) => i).filter((i) => i !== 11));
  const first = runBatchFixture(t, { count: 20, active, workflowRunNumber: "2" });
  const rerun = runBatchFixture(t, { count: 20, active, workflowRunNumber: "2" });
  assert.deepEqual(rerun.attempted, first.attempted);
  assert.deepEqual(rerun.removed, first.removed);
});

test("removing an override also removes the comment block directly above it", () => {
  const foo = "foo@>=1.0.0 <1.0.3";
  const text = "overrides:\n  # GHSA-xxxx: foo CVE\n  # remove when upstream bumps\n  " + foo + ": 1.0.4\n\n  # bar note\n  bar@>=2.0.0 <2.0.3: 2.0.4\n";
  assert.equal(workspaceRangeCandidates(text, new Set([foo])).text,
    "overrides:\n\n  # bar note\n  bar@>=2.0.0 <2.0.3: 2.0.4\n");
  assert.equal(workspaceRangeCandidates("overrides:\n  # why\n  " + foo + ": 1.0.4\n", new Set([foo])).text,
    "overrides: {}\n");
});

test("logs why each rejected trial was rejected", (t) => {
  const { logs } = runBatchFixture(t, { count: 2, active: new Set([0]) });
  assert.match(logs.join("\n"), /pkg00@>=1\.0\.0 <1\.0\.3.*changes the locked dependency graph/);
  assert.doesNotMatch(logs.join("\n"), /pkg01.*(changes the locked|failed)/);
});

test("logs the error message when a trial throws", (t) => {
  const root = mkdtempSync(join(tmpdir(), "neutral-override-err-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspacePath = join(root, "pnpm-workspace.yaml");
  const lockfile = join(root, "pnpm-lock.yaml");
  writeFileSync(workspacePath, "overrides:\n  foo@>=1.0.0 <1.0.3: 1.0.4\n");
  writeFileSync(lockfile, "lockfileVersion: '9.0'\npackages:\n  lock@1.0.0:\n    resolution: {integrity: o}\n");
  const logs = [];
  const snapshot = () => {
    const workspace = readFileSync(workspacePath, "utf8");
    return { workspace, files: { [workspacePath]: workspace, [lockfile]: readFileSync(lockfile, "utf8") } };
  };
  pruneResolutionNeutralOverrides({
    workspacePath, trackedLockfilePaths: [lockfile], snapshot,
    restore: ({ files }) => { for (const [p, c] of Object.entries(files)) writeFileSync(p, c); },
    regenerate: () => { throw new Error("spawnSync pnpm ETIMEDOUT"); },
    log: (m) => logs.push(m),
  });
  assert.match(logs.join("\n"), /foo@>=1\.0\.0 <1\.0\.3.*failed: spawnSync pnpm ETIMEDOUT/);
});

test("an override added during this run is never trialed, only entries from the original file", (t) => {
  const root = mkdtempSync(join(tmpdir(), "neutral-override-new-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspacePath = join(root, "pnpm-workspace.yaml");
  const lockfile = join(root, "pnpm-lock.yaml");
  const oldKey = "old@>=1.0.0 <1.0.3";
  const newKey = "fresh@<2.0.0";
  writeFileSync(workspacePath, `overrides:\n  ${oldKey}: 1.0.4\n  ${newKey}: ^2.0.0\n`);
  writeFileSync(lockfile, "lockfileVersion: '9.0'\npackages:\n  lock@1.0.0:\n    resolution: {integrity: o}\n");
  const snapshot = () => {
    const workspace = readFileSync(workspacePath, "utf8");
    return { workspace, files: { [workspacePath]: workspace, [lockfile]: readFileSync(lockfile, "utf8") } };
  };
  const removed = pruneResolutionNeutralOverrides({
    workspacePath, trackedLockfilePaths: [lockfile], snapshot,
    originalWorkspace: `overrides:\n  ${oldKey}: 1.0.4\n`,
    restore: ({ files }) => { for (const [p, c] of Object.entries(files)) writeFileSync(p, c); },
    regenerate: () => {},
    log: () => {},
  });
  assert.deepEqual(removed, [oldKey]);
  assert.equal(readFileSync(workspacePath, "utf8"), `overrides:\n  ${newKey}: ^2.0.0\n`);
});

test("the trial limit sets how many candidates one run tries and how far the window moves", (t) => {
  const active = new Set(Array.from({ length: 20 }, (_, i) => i));
  const first = runBatchFixture(t, { count: 20, active, workflowRunNumber: "2", maxTrials: 3 });
  assert.equal(first.trials, 3);
  assert.deepEqual(first.attempted.map((group) => first.keys.indexOf(group[0])), [3, 4, 5]);
  assert.match(first.logs.join("\n"), /17 left unverified/);
  const wide = runBatchFixture(t, { count: 20, active, maxTrials: 30 });
  assert.equal(wide.trials, 20);
});

test("a trial limit of zero skips the cleanup without running pnpm", (t) => {
  const { trials, removed } = runBatchFixture(t, { count: 5, maxTrials: 0 });
  assert.equal(trials, 0);
  assert.deepEqual(removed, []);
});

test("parseOverrideTrialLimit accepts a non-negative integer and falls back to eight otherwise", () => {
  const warnings = [];
  const parse = (value) => parseOverrideTrialLimit(value, (message) => warnings.push(message));
  assert.equal(parse(undefined), 8);
  assert.equal(parse(""), 8);
  assert.equal(parse("20"), 20);
  assert.equal(parse("0"), 0);
  assert.equal(warnings.length, 0);
  for (const bad of ["-1", "1.5", "many"]) assert.equal(parse(bad), 8);
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /override-trial-limit/);
});

test("an existing selector whose replacement was changed during this run is not trialed", (t) => {
  const root = mkdtempSync(join(tmpdir(), "neutral-override-bumped-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspacePath = join(root, "pnpm-workspace.yaml");
  const lockfile = join(root, "pnpm-lock.yaml");
  writeFileSync(workspacePath, "overrides:\n  foo@<1.0.3: 1.0.4\n  bar@<2.0.0: '^2.0.1'\n  baz@<3.0.0: 3.0.1\n");
  writeFileSync(lockfile, "lockfileVersion: '9.0'\npackages:\n  lock@1.0.0:\n    resolution: {integrity: o}\n");
  const snapshot = () => {
    const workspace = readFileSync(workspacePath, "utf8");
    return { workspace, files: { [workspacePath]: workspace, [lockfile]: readFileSync(lockfile, "utf8") } };
  };
  const removed = pruneResolutionNeutralOverrides({
    workspacePath, trackedLockfilePaths: [lockfile], snapshot,
    // foo's target was raised from 1.0.3, bar's quoting differs but not its version.
    originalWorkspace: "overrides:\n  foo@<1.0.3: 1.0.3\n  bar@<2.0.0: ^2.0.1\n  baz@<3.0.0: 3.0.1\n",
    restore: ({ files }) => { for (const [p, c] of Object.entries(files)) writeFileSync(p, c); },
    regenerate: () => {},
    log: () => {},
  });
  assert.deepEqual(removed, ["bar@<2.0.0", "baz@<3.0.0"]);
  assert.equal(readFileSync(workspacePath, "utf8"), "overrides:\n  foo@<1.0.3: 1.0.4\n");
});
