import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const commentScript = /(sticky|erd)-comment\.sh/;
const fromEvent = "${{ github.event.pull_request.number }}";
const callers = {
  plan: fromEvent,
  "preview-comment": fromEvent,
  "preview-cleanup": fromEvent,
  "erd-schema-comment": "${{ inputs.pr-number || github.event.pull_request.number }}",
};

for (const [name, expected] of Object.entries(callers)) {
  test(`${name}: the comment step receives the pull request number`, async () => {
    const action = parse(await readFile(path.join(repositoryRoot, name, "action.yaml"), "utf8"));
    const posting = action.runs.steps.filter((step) => commentScript.test(step.run ?? ""));
    assert.ok(posting.length > 0, `${name} must run a comment script`);
    for (const step of posting) {
      assert.equal(step.env.PR_NUMBER, expected, step.name);
    }
  });
}
