import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parse } from "yaml";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflowsDirectory = path.join(repositoryRoot, ".github", "workflows");

test("renovate.json constrains pnpm to the version every workflow pins", async () => {
  const { constraints } = JSON.parse(await fs.readFile(path.join(repositoryRoot, "renovate.json"), "utf8"));

  const pinned = new Set();
  for (const file of await fs.readdir(workflowsDirectory)) {
    if (!file.endsWith(".yaml")) continue;
    const workflow = parse(await fs.readFile(path.join(workflowsDirectory, file), "utf8"));
    for (const job of Object.values(workflow.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith("pnpm/action-setup@")) pinned.add(String(step.with?.version));
      }
    }
  }

  assert.deepEqual([...pinned], [constraints.pnpm]);
});
