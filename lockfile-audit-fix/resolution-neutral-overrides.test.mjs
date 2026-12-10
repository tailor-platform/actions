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
  const candidates = workspaceRangeCandidates(baseline);
  assert.deepEqual(candidates.map(({ key }) => key), ["@scope/stale@>=5.0.5 <5.0.8"]);
  assert.equal(candidates[0].text, baseline.replace('  "@scope/stale@>=5.0.5 <5.0.8": "5.1.2"\n', ""));
  assert.equal(workspaceRangeCandidates("overrides:\n  foo@>=1.0.0 <1.0.3: 1.0.4\n")[0].text, "overrides: {}\n");
  assert.deepEqual(workspaceRangeCandidates("overrides:\n  foo@>=1.0.0 <1.0.3: 1.0.4\n  ? something\n"), []);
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
  const removed = pruneResolutionNeutralOverrides({
    workspacePath, trackedLockfilePaths: [primary,secondary], snapshot, restore,
    regenerate: () => {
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
  assert.equal(snapshot().workspace,baselineWorkspace.replace("  " + keys[0] + ": 1.0.4\n",""));
  assert.equal(snapshot().files[manifest],"{}");
  assert.match(snapshot().files[secondary],/original/);
});
