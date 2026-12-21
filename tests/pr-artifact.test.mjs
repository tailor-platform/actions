import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { artifactGh } from "./artifact-gh.mjs";

const execute = promisify(execFile);
const script = fileURLToPath(new URL("../_internal/lib/pr-artifact.sh", import.meta.url));
// The pattern the API answers a rejected name with.
const validName = /^[\p{L}\p{N}]\p{M}*(?:[ ._-]*[\p{L}\p{N}]\p{M}*)*$/u;

async function put(context, name, { gh, env = {} } = {}) {
  const fake = gh ?? await artifactGh(context);
  const directory = await mkdtemp(path.join(os.tmpdir(), "pr-artifact-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const body = path.join(directory, "body.md");
  await writeFile(body, "# Details\n");
  const result = await execute("bash", ["--noprofile", "--norc", "-c",
    `. "${script}"; status=0; put_pr_artifact "$NAME" "$BODY" deadbeef || status=$?; printf 'status=%s url=%s\\n' "$status" "$PR_ARTIFACT_URL"`,
  ], {
    env: {
      PATH: `${fake.bin}:${process.env.PATH}`,
      RUNNER_TEMP: directory,
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "owner/repo",
      PR_NUMBER: "42",
      NAME: name,
      BODY: body,
      ...env,
    },
  });
  const [call] = await fake.calls();
  return {
    stdout: result.stdout,
    name: call && decodeURIComponent(call[5].replace("repos/owner/repo/pulls/42/artifacts/", "")),
    leftovers: (await readdir(directory)).filter((file) => file !== "body.md"),
  };
}

test("publishes a valid name as it is and links the artifact's page", async (context) => {
  for (const name of ["plan stg", "plan 本番", "plan café", "preview my-app-pr-42"]) {
    const { stdout, name: published, leftovers } = await put(context, name);
    assert.equal(published, name);
    assert.equal(stdout, "status=0 url=https://github.com/owner/repo/pull/42/artifacts/7\n");
    assert.deepEqual(leftovers, []);
  }
});

test("gives labels that need cleaning distinct, valid names", async (context) => {
  const labels = ["plan prod/us", "plan prod-us", "plan staging (US)", "plan staging -US", "plan a//b", "plan a-b",
    "plan a \u0301b", "plan ✅", `plan ${"x".repeat(300)}`, `plan ${"x".repeat(301)}`];
  const names = [];
  for (const label of labels) names.push((await put(context, label)).name);
  for (const name of names) {
    assert.match(name, validName);
    assert.ok(name.length <= 231, `${name.length} characters`);
  }
  assert.equal(new Set(names).size, labels.length, names.join("\n"));
  assert.match(names[0], /^plan prod-us \d+$/);
  assert.equal(names[1], "plan prod-us");
  assert.match(names[4], /^plan a-b \d+$/);
});

test("warns, posting the comment without the link, when the API rejects the artifact", async (context) => {
  const gh = await artifactGh(context, { status: 1, stderr: "HTTP 422: Validation Failed" });
  const { stdout, leftovers } = await put(context, "plan stg", { gh });
  assert.equal(stdout,
    "::warning::Could not publish plan stg to the pull request's Artifacts tab, so the comment is posted without the link: HTTP 422: Validation Failed \n" +
    "status=1 url=\n");
  assert.deepEqual(leftovers, []);
});

test("says the API did not answer in time when the call times out", async (context) => {
  const gh = await artifactGh(context, { status: 124, stderr: "" });
  const { stdout } = await put(context, "plan stg", { gh });
  assert.match(stdout, /^::warning::Could not publish plan stg .*: no answer within 60 seconds\nstatus=1 url=\n$/);
});

test("warns instead of linking when the API answers without an artifact number", async (context) => {
  const gh = await artifactGh(context, { response: '{"message":"Not Found"}' });
  const { stdout } = await put(context, "plan stg", { gh });
  assert.match(stdout, /^::warning::Could not publish plan stg .*: \{"message":"Not Found"\}\nstatus=1 url=\n$/);
});

test("publishes nothing on GitHub Enterprise Server and says how to stop trying", async (context) => {
  const gh = await artifactGh(context);
  const { stdout, name } = await put(context, "plan stg", { gh, env: { GITHUB_SERVER_URL: "https://ghes.example.com" } });
  assert.equal(name, undefined);
  assert.equal(stdout,
    "::warning::plan stg was not published: GitHub Enterprise Server has no pull request artifacts. Set pr-artifact to false to stop trying; the comment is posted without the link.\n" +
    "status=1 url=\n");
});
