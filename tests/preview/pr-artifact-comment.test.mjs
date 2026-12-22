import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { artifactGh } from "../artifact-gh.mjs";
import { loadAction, runStep } from "./helpers.mjs";

const previewCommentPath = fileURLToPath(new URL("../../preview-comment", import.meta.url));

const commentEnv = {
  WORKSPACE_ID: "0a1b2c3d-0000-4000-8000-000000000000",
  WORKSPACE_NAME: "my-app-pr-42",
  STATUS: "success",
  APP_URL: "https://app.example.com",
  MENTION_ENABLED: "",
  PR_NUMBER: "42",
  PR_HEAD_SHA: "deadbeef",
  RUN_URL: "https://github.com/owner/repo/actions/runs/1",
  EXPIRES_ROW: "",
};

const temporaryDirectory = async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "preview-artifact-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

const outputValue = (output, name) =>
  output.split("\n").find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1);

const change = (action, index) => ({ action, name: `${action}${index}`, namespace: "main" });
const changesOf = (counts) =>
  Object.entries(counts).flatMap(([action, total]) => Array.from({ length: total }, (_, index) => change(action, index)));
const applied = (counts, extras = {}) =>
  JSON.stringify({ status: "applied", workspaceId: "ws", summary: counts, changes: changesOf(counts), ...extras });

const renderDeployed = async (context, deployResult) => {
  const action = await loadAction("preview-comment");
  const result = await runStep(context, {
    action,
    stepId: "deployed",
    env: { DEPLOY_RESULT: deployResult, RUNNER_TEMP: await temporaryDirectory(context), GITHUB_ACTION_PATH: previewCommentPath },
  });
  assert.equal(result.code, 0, result.stderr);
  const file = outputValue(result.output, "file");
  return file ? readFile(file, "utf8") : "";
};

test("preview-comment: renders the changes a deploy applied, with past-tense totals and no destructive warning", async (context) => {
  const text = await renderDeployed(context, applied({ create: 1, update: 2, delete: 3, replace: 4 }));
  for (const line of ["+ main/create0", "~ main/update1", "- main/delete2", "± main/replace3"]) {
    assert.ok(text.split("\n").includes(line), line);
  }
  assert.equal(text.trimEnd().split("\n").at(-1), "Deployed: 1 created, 2 updated, 3 deleted, 4 replaced");
  assert.doesNotMatch(text, /Plan:|\[!WARNING\]/);
});

test("preview-comment: leaves replacements out of the totals when the deploy replaced nothing", async (context) => {
  const text = await renderDeployed(context, applied({ create: 1, update: 0, delete: 0, replace: 0 }));
  assert.equal(text.trimEnd().split("\n").at(-1), "Deployed: 1 created, 0 updated, 0 deleted");
});

test("preview-comment: lists the warnings a deploy reported with their messages", async (context) => {
  const warnings = [{ type: "migrationNotice", message: "Run the data migration first", context: {} }];
  const text = await renderDeployed(context, applied({ create: 1, update: 0, delete: 0, replace: 0 }, { warnings }));
  assert.match(text, /^Warnings:\n {2}migrationNotice Run the data migration first$/m);
});

test("preview-comment: shows only the totals of a deploy result that lists no changes (SDK before 2.57.0)", async (context) => {
  const result = JSON.stringify({ status: "applied", summary: { create: 2, update: 1, delete: 0 } });
  assert.equal((await renderDeployed(context, result)).trimEnd(), "Deployed: 2 created, 1 updated, 0 deleted");
});

for (const [name, result] of [
  ["not JSON", "plugin chatter\n{}"],
  ["a dry run", JSON.stringify({ status: "dryRun", summary: { create: 1, update: 0, delete: 0 }, changes: [] })],
  ["an applied result without counts or changes", JSON.stringify({ status: "applied" })],
]) {
  test(`preview-comment: renders no deployed changes for ${name}`, async (context) => {
    assert.equal(await renderDeployed(context, result), "");
  });
}

test("preview-comment: renders the deployed changes in a step of its own that cannot fail the comment, for a successful deploy on a pull request only", async () => {
  const action = await loadAction("preview-comment");
  const step = action.runs.steps.find((candidate) => candidate.id === "deployed");
  assert.equal(step["continue-on-error"], true);
  assert.equal(step.if, "inputs.pr-artifact == 'true' && inputs.status == 'success' && inputs.deploy-result != '' && github.event.pull_request.number != ''");
  assert.equal(step.env.DEPLOY_RESULT, "${{ inputs.deploy-result }}");
  const build = action.runs.steps.find((candidate) => candidate.id === "build");
  assert.equal(build.env.PR_ARTIFACT, "${{ inputs.pr-artifact }}");
  assert.equal(build.env.DEPLOYED_FILE, "${{ steps.deployed.outputs.file }}");
  assert.equal(action.inputs["pr-artifact"].default, "false");
  assert.equal(action.inputs["deploy-result"].default, "");
});

const commentBody = (output) => output.match(/^body<<(.+)\n([\s\S]*)\n\1\n$/m)[2];

const buildWithArtifact = async (context, { gh, deployed = "+ main/create0\nDeployed: 1 created, 0 updated, 0 deleted\n", env = {} }) => {
  const runnerTemp = await temporaryDirectory(context);
  const deployedFile = path.join(runnerTemp, "deployed");
  if (deployed !== null) await writeFile(deployedFile, deployed);
  const action = await loadAction("preview-comment");
  const result = await runStep(context, {
    action,
    stepId: "build",
    gh: gh.script,
    env: {
      ...commentEnv,
      PR_ARTIFACT: "true",
      DEPLOYED_FILE: deployed === null ? "" : deployedFile,
      GITHUB_ACTION_PATH: previewCommentPath,
      GITHUB_SERVER_URL: "https://github.com",
      RUNNER_TEMP: runnerTemp,
      TMPDIR: runnerTemp,
      ...env,
    },
  });
  assert.equal(result.code, 0, result.stderr);
  return { ...result, body: commentBody(result.output), leftovers: await readdir(runnerTemp) };
};

test("preview-comment: publishes the table and the deployed changes as an artifact and links it from the comment", async (context) => {
  const gh = await artifactGh(context, { response: '{"number":9}' });
  const { body, leftovers } = await buildWithArtifact(context, { gh });
  const [call] = await gh.calls();
  assert.deepEqual(call.slice(0, 7), [
    "api", "--method", "PUT", "-H", "X-GitHub-Api-Version: 2026-03-10",
    "repos/owner/repo/pulls/42/artifacts/preview%20my-app-pr-42", "--input",
  ]);
  const payload = await gh.payload();
  assert.equal(payload.type, "generic");
  assert.equal(payload.commit_oid, "deadbeef");
  assert.match(payload.body, /^## ✅ Tailor Platform Preview \(`my-app-pr-42`\)\n/);
  assert.match(payload.body, /\| App URL \| <https:\/\/app\.example\.com> \|/);
  assert.match(payload.body, /### Deployed changes\n\n```\n\+ main\/create0\nDeployed: 1 created, 0 updated, 0 deleted\n```/);
  assert.deepEqual(leftovers, []);
  assert.equal(body.split("\n")[0], `<!-- tailor-preview: my-app-pr-42 id=${commentEnv.WORKSPACE_ID} -->`);
  assert.match(body, /\| App URL \| <https:\/\/app\.example\.com> \|/);
  assert.equal(
    body.split("\n").at(-1),
    "[View run](https://github.com/owner/repo/actions/runs/1) · [Deploy details in the Artifacts tab](https://github.com/owner/repo/pull/42/artifacts/9)",
  );
});

for (const [name, deployed] of [["no deployed changes were rendered", null], ["the rendered changes are empty", ""]]) {
  test(`preview-comment: publishes the table without a Deployed changes section when ${name}`, async (context) => {
    const gh = await artifactGh(context);
    await buildWithArtifact(context, { gh, deployed });
    const payload = await gh.payload();
    assert.match(payload.body, /\| App URL \|/);
    assert.doesNotMatch(payload.body, /Deployed changes/);
  });
}

test("preview-comment: posts the comment without a link and warns when the artifact cannot be published", async (context) => {
  const gh = await artifactGh(context, { status: 1, stderr: "HTTP 502: Bad Gateway" });
  const { body, stdout } = await buildWithArtifact(context, { gh });
  assert.match(stdout, /^::warning::Could not publish preview my-app-pr-42 to the pull request's Artifacts tab, .*: HTTP 502: Bad Gateway/m);
  assert.equal(body.split("\n")[0], `<!-- tailor-preview: my-app-pr-42 id=${commentEnv.WORKSPACE_ID} -->`);
  assert.equal(body.split("\n").at(-1), "[View run](https://github.com/owner/repo/actions/runs/1)");
});

test("preview-comment: publishes no artifact unless pr-artifact is true", async (context) => {
  const gh = await artifactGh(context);
  const { body } = await buildWithArtifact(context, { gh, env: { PR_ARTIFACT: "false" } });
  assert.deepEqual(await gh.calls(), []);
  assert.doesNotMatch(body, /Artifacts tab/);
});

for (const status of ["failure", "deleted"]) {
  test(`preview-comment: publishes no artifact when the status is ${status}`, async (context) => {
    const gh = await artifactGh(context);
    const { body } = await buildWithArtifact(context, { gh, deployed: null, env: { STATUS: status } });
    assert.deepEqual(await gh.calls(), []);
    assert.doesNotMatch(body, /Artifacts tab/);
  });
}
