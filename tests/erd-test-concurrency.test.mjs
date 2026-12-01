import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const workflows = path.join(fileURLToPath(new URL("../", import.meta.url)), ".github/workflows");
const postsErdComment = /erd-(schema-)?comment/;
const sharedGroup = /^erd-comment-marker-\$\{\{ github\.event\.pull_request\.number( \|\| inputs\.pr-number)? \}\}$/;

const jobsPostingErdComment = [];
for (const file of (await readdir(workflows)).filter((name) => /^test-.*\.ya?ml$/.test(name)).sort()) {
  const workflow = parse(await readFile(path.join(workflows, file), "utf8"));
  for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
    const steps = job.steps ?? [];
    if (steps.some((step) => postsErdComment.test(step.uses ?? "") || postsErdComment.test(step.run ?? ""))) {
      jobsPostingErdComment.push({ file, name, job });
    }
  }
}

test("the test jobs that post the ERD comment are found", () => {
  assert.ok(jobsPostingErdComment.length >= 2, "expected the ERD comment test and the ERD schema test");
});

for (const { file, name, job } of jobsPostingErdComment) {
  test(`${file}: ${name} waits in the group shared by the jobs that post the ERD comment, without cancelling a running job or a waiting one`, () => {
    assert.match(job.concurrency?.group ?? "", sharedGroup);
    assert.equal(job.concurrency["cancel-in-progress"], false);
    assert.equal(job.concurrency.queue, "max");
  });
}
