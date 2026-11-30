import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const commentScript = /(sticky|erd)-comment\.sh/;
const forwarding = ["plan", "preview-comment", "preview-cleanup", "erd-schema-comment"];

const load = async (name) => parse(await readFile(path.join(repositoryRoot, name, "action.yaml"), "utf8"));

for (const name of forwarding) {
  test(`${name}: sticky is off by default and reaches the comment step`, async () => {
    const action = await load(name);
    assert.equal(action.inputs.sticky.default, "false");
    const posting = action.runs.steps.filter((step) => commentScript.test(step.run ?? ""));
    assert.ok(posting.length > 0, `${name} must run the comment script`);
    for (const step of posting) {
      assert.equal(step.env.STICKY, "${{ inputs.sticky }}", step.name);
    }
  });
}
