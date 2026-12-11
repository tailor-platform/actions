import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneResolutionNeutralOverrides, workspaceRangeCandidates } from "./lockfile-audit-fix.mjs";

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
  assert.deepEqual(workspaceRangeCandidates(baseline).keys, [stale]);
  assert.equal(workspaceRangeCandidates(baseline, new Set([stale])).text,
    baseline.replace('  "@scope/stale@>=5.0.5 <5.0.8": "5.1.2"\n', ""));
  const foo = "foo@>=1.0.0 <1.0.3";
  assert.equal(workspaceRangeCandidates("overrides:\n  " + foo + ": 1.0.4\n", new Set([foo])).text,
    "overrides: {}\n");
  assert.deepEqual(workspaceRangeCandidates("overrides:\n  " + foo + ": 1.0.4\n  ? something\n").keys, []);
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
  assert.equal(trials, 5);
  assert.equal(snapshot().workspace,baselineWorkspace.replace("  " + keys[0] + ": 1.0.4\n",""));
  assert.equal(snapshot().files[manifest],"{}");
  assert.match(snapshot().files[secondary],/original/);
});


function runBatchFixture(t, { count, active = new Set(), workflowRunNumber }) {
  const root = mkdtempSync(join(tmpdir(), "neutral-override-batch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspacePath = join(root, "pnpm-workspace.yaml");
  const lockfile = join(root, "pnpm-lock.yaml");
  const keys = Array.from({ length: count }, (_, i) => `pkg${i}@>=1.0.0 <1.0.3`);
  const lines = keys.map((key) => `  ${key}: 1.0.4\n`);
  writeFileSync(workspacePath, "overrides:\n" + lines.join(""));
  const graph = "packages:\n  lock@1.0.0:\n    resolution: {integrity: original}\n";
  writeFileSync(lockfile, "lockfileVersion: '9.0'\n" + graph);
  let trials = 0;
  const logs = [];
  const attempted = [];
  const removed = pruneResolutionNeutralOverrides({
    workspacePath, trackedLockfilePaths: [lockfile], workflowRunNumber,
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

test("tries all nine candidates in one pnpm run when the whole set is neutral", (t) => {
  const { keys, trials, removed, workspace } = runBatchFixture(t, { count: 9 });
  assert.deepEqual(removed, keys);
  assert.equal(trials, 1);
  assert.equal(workspace, "overrides: {}\n");
});

test("a rejected batch is split and candidates after the eighth entry can be removed", (t) => {
  const { keys, trials, removed, workspace } = runBatchFixture(t, { count: 9, active: new Set([0]) });
  assert.deepEqual([...removed].sort(), keys.slice(1).sort());
  assert.equal(trials, 7);
  assert.ok(workspace.includes(keys[0]));
  assert.ok(keys.slice(1).every((key) => !workspace.includes(key)));
});

test("stops at the trial budget and reports unresolved candidates without publishing unsafe changes", (t) => {
  const { keys, trials, removed, workspace, logs } = runBatchFixture(t, {
    count: 9, active: new Set([0, 1, 2, 3, 4, 5, 6, 7]),
  });
  assert.deepEqual(removed, []);
  assert.equal(trials, 8);
  assert.ok(keys.every((key) => workspace.includes(key)));
  assert.match(logs.join("\n"), /[1-9] left unverified/);
});

test("six consecutive runs reach all sixteen candidates even when no batch can be removed", (t) => {
  const count = 16;
  const active = new Set(Array.from({ length: count }, (_, i) => i));
  const seen = new Set();
  for (let run = 4; run < 10; run++) {
    const result = runBatchFixture(t, { count, active, workflowRunNumber: String(run) });
    assert.deepEqual(result.removed, []);
    assert.equal(result.trials, 8);
    for (const group of result.attempted) if (group.length === 1) seen.add(group[0]);
  }
  assert.equal(seen.size, count);
});

test("the rotating individual window removes a neutral candidate previously skipped at the cap", (t) => {
  const active = new Set(Array.from({ length: 16 }, (_, i) => i).filter((i) => i !== 9));
  const early = runBatchFixture(t, { count: 16, active, workflowRunNumber: "5" });
  const later = runBatchFixture(t, { count: 16, active, workflowRunNumber: "6" });
  assert.deepEqual(early.removed, []);
  assert.deepEqual(later.removed, [later.keys[9]]);
  assert.ok(later.keys.every((key, i) => i === 9 || later.workspace.includes(key)));
  assert.equal(later.trials, 8);
});

test("small groups reach every candidate within the budget without reserving a rotating trial", (t) => {
  const result = runBatchFixture(t, { count: 4, active: new Set([0, 1, 2]), workflowRunNumber: "42" });
  assert.deepEqual(result.removed, result.keys.slice(3));
  assert.equal(result.trials, 7);
  assert.doesNotMatch(result.logs.join("\n"), /prioritizing \d+ individual/);
});
