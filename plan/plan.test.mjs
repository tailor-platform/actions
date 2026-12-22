import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { parse } from "yaml";
import { artifactGh } from "../tests/artifact-gh.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const executeFile = promisify(execFile);
const action = parse(await fs.readFile(path.join(repositoryRoot, "plan/action.yaml"), "utf8"));
const mergeStep = action.runs.steps.find((step) => step.name === "Merge base branch");
const dryRunStep = action.runs.steps.find((step) => step.name === "Run dry-run");

async function createFixture(t) {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "plan-test-"));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  return fixture;
}

function runStep(step, env) {
  return executeFile("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step.run], { env });
}

async function runMergeStep(t, env) {
  const fixture = await createFixture(t);
  const fakeBin = path.join(fixture, "bin");
  const calls = path.join(fixture, "git-calls");
  await fs.mkdir(fakeBin);
  await fs.writeFile(
    path.join(fakeBin, "git"),
    `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done >> "${calls}"\necho --- >> "${calls}"\n`,
    { mode: 0o755 },
  );
  await runStep(mergeStep, {
    PATH: `${fakeBin}:${process.env.PATH}`,
    GITHUB_SERVER_URL: "https://github.com",
    BASE_REF: "main",
    ...env,
  });
  const recorded = await fs.readFile(calls, "utf8");
  return recorded
    .split("---\n")
    .filter(Boolean)
    .map((call) => call.split("\n").filter(Boolean));
}

async function runDryRunStep(t, { stdout = "", stderr = "", status = 0 }) {
  const fixture = await createFixture(t);
  const runner = path.join(fixture, "run");
  const calls = path.join(fixture, "calls");
  const output = path.join(fixture, "github-output");
  await fs.writeFile(
    runner,
    "#!/bin/sh\n" +
      'printf "%s\\n" "$TAILOR_PLATFORM_WORKSPACE_ID $*" >> "$FAKE_CALLS"\n' +
      'printf "%s" "$FAKE_STDOUT"\nprintf "%s" "$FAKE_STDERR" >&2\nexit "$FAKE_STATUS"\n',
    { mode: 0o755 },
  );
  const result = await runStep(dryRunStep, {
    PATH: process.env.PATH,
    GITHUB_ACTION_PATH: path.join(repositoryRoot, "plan"),
    TAILOR_PLATFORM_WORKSPACE_ID: "ws",
    TAILOR_RUN: runner,
    GITHUB_OUTPUT: output,
    FAKE_CALLS: calls,
    FAKE_STDOUT: stdout,
    FAKE_STDERR: stderr,
    FAKE_STATUS: String(status),
  });
  const raw = await fs.readFile(output, "utf8");
  const [, exitCode] = raw.match(/^exit-code=(.+)$/m);
  const [, , body] = raw.match(/^output<<(.+)\n([\s\S]*?)\n\1$/m);
  const [, , warning] = raw.match(/^warning<<(.+)\n([\s\S]*?)\n\1$/m);
  return { log: result.stdout, text: body, warning, exitCode, callsPath: calls, runner };
}

const header = (token) =>
  `http.https://github.com/.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

test("authenticates only the base-branch fetch with github-token, without writing it to git config", async (t) => {
  const [fetch] = await runMergeStep(t, { GH_TOKEN: "test-token" });
  assert.deepEqual(fetch.slice(-5), ["-c", header("test-token"), "fetch", "origin", "main"]);
});

test("drops a header the checkout persisted before adding github-token, so the fetch does not send two Authorization headers", async (t) => {
  const [fetch] = await runMergeStep(t, { GH_TOKEN: "test-token" });
  assert.deepEqual(fetch.slice(0, 2), ["-c", "http.https://github.com/.extraheader="]);
});

test("keeps the header on one line for a token longer than base64's default line width", async (t) => {
  const token = "t".repeat(200);
  const [fetch] = await runMergeStep(t, { GH_TOKEN: token });
  assert.equal(fetch[3], header(token));
});

test("fetches the base branch without extra credentials when no github-token is given", async (t) => {
  const [fetch] = await runMergeStep(t, { GH_TOKEN: "" });
  assert.deepEqual(fetch, ["fetch", "origin", "main"]);
});

test("passes the token to the step through an environment variable rather than inlining it into the script", () => {
  assert.equal(mergeStep.env.GH_TOKEN, "${{ inputs.github-token }}");
  assert.doesNotMatch(mergeStep.run, /\$\{\{/);
});

const cliError = JSON.stringify({ error: {
  code: "WORKSPACE_NOT_FOUND",
  message: 'Workspace "ws" was not found.',
  details: "Check the workspace-id input.",
  suggestion: "Run tailor workspace list.",
} }) + "\n";

test("turns the CLI's JSON error into readable text and an error annotation in the job log when the dry-run fails", async (t) => {
  const { log, exitCode, warning } = await runDryRunStep(t, { stderr: cliError, status: 1 });
  assert.match(log, /^Error \[WORKSPACE_NOT_FOUND\]: Workspace "ws" was not found\.$/m);
  assert.match(log, /^ {2}Details: Check the workspace-id input\.$/m);
  assert.match(log, /^ {2}Suggestion: Run tailor workspace list\.$/m);
  assert.match(log, /^::error title=WORKSPACE_NOT_FOUND::Error \[WORKSPACE_NOT_FOUND\]: Workspace "ws" was not found\.%0A {2}Details: /m);
  assert.doesNotMatch(log, /"error":/);
  assert.equal(exitCode, "1");
  assert.equal(warning, "");
});

test("shows the CLI's JSON error as readable text, without the annotation, in the PR comment and step summary", async (t) => {
  const { comment, summary } = await runPresentation(t, { stderr: cliError, status: 1 });
  for (const text of [comment, summary]) {
    assert.match(text, /Error \[WORKSPACE_NOT_FOUND\]: Workspace "ws" was not found\./);
    assert.doesNotMatch(text, /"error":|::error/);
  }
});

test("keeps stderr lines that are not the CLI's JSON error as they are", async (t) => {
  const { log } = await runDryRunStep(t, { stderr: `warn: slow\n${cliError}{"not":"an error"}\n`, status: 1 });
  assert.match(log, /^warn: slow$/m);
  assert.match(log, /^\{"not":"an error"\}$/m);
});

test("tells how to provision the workspace when workspace-id is empty, since deploy refuses an empty one", async (t) => {
  const step = action.runs.steps.find((candidate) => candidate.name === "Write step summary (not provisioned)");
  const fixture = await createFixture(t);
  const summary = path.join(fixture, "summary.md");
  await runStep(step, { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: summary, LABEL: "stg" });
  assert.equal(
    await fs.readFile(summary, "utf8"),
    "### ⏭️ Tailor Platform Plan (stg)\n\n" +
      "Workspace is not yet provisioned: TAILOR_PLATFORM_WORKSPACE_ID is empty. Create the workspace with `tailor workspace create`, then set its ID in that variable (`tailor setup ci env` prints the command).\n",
  );
});

const commentStep = action.runs.steps.find((step) => step.name === "Build plan comment body");
const failStep = action.runs.steps.find((step) => step.name === "Fail on plan error");

const gone = { action: "delete", name: "Gone", labels: ["table", "gqlPermission"], namespace: "main" };
const web = { action: "replace", name: "web", labels: ["oauth2Client"], namespace: "repro-auth" };
const planJson = (changes = [], extras = {}) => JSON.stringify({
  summary: Object.fromEntries(["create", "update", "delete", "replace"].map((action) =>
    [action, changes.filter((entry) => entry.action === action).length],
  )),
  changes, warnings: [], conflicts: [], ...extras,
}) + "\n";

const artifactEnv = (gh, env = {}) => ({
  PATH: `${gh.bin}:${process.env.PATH}`,
  PR_ARTIFACT: "true",
  GH_TOKEN: "test-token",
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_REPOSITORY: "owner/repo",
  PR_NUMBER: "42",
  PR_HEAD_SHA: "deadbeef",
  ...env,
});

async function runPresentation(t, inputs, overrides = {}) {
  const result = await runDryRunStep(t, inputs);
  const fixture = await createFixture(t);
  const output = path.join(fixture, "github-output");
  const summary = path.join(fixture, "summary");
  const env = {
    PATH: process.env.PATH,
    GITHUB_ACTION_PATH: path.join(repositoryRoot, "plan"),
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
    TAILOR_RUN: result.runner,
    WORKSPACE_ID: "ws",
    LABEL: "stg",
    PLAN_WARNING: result.warning,
    DRY_RUN_OUTPUT: result.text,
    DRY_RUN_EXIT_CODE: result.exitCode,
    FAKE_CALLS: result.callsPath,
    FAKE_STDOUT: planJson(),
    FAKE_STATUS: "0",
    ...overrides,
  };
  const commentLog = await runStep(commentStep, env);
  await runStep(action.runs.steps.find((step) => step.name === "Write step summary"), env);
  const [, , comment] = (await fs.readFile(output, "utf8")).match(/^body<<(.+)\n([\s\S]*)\n\1\n$/m);
  const calls = (await fs.readFile(result.callsPath, "utf8")).trim().split("\n");
  assert.deepEqual(calls, ["ws tailor deploy --dry-run --yes --json"]);
  return { ...result, comment, commentLog: commentLog.stdout, summary: await fs.readFile(summary, "utf8") };
}

test("uses the same JSON for the warning, details, step summary, and job log", async (t) => {
  const stdout = `yarn run v1.22.22\n{"changes":[]}\n${planJson([gone, web, { ...gone, labels: ["workflow"] }])}Done.\n`;
  const { comment, log, summary, text } = await runPresentation(t, { stdout, stderr: "CLI stderr diagnostic\n" });
  const [warning, details] = comment.split("<details>");
  assert.match(warning, /\*\*Deletes 2 resources\*\*/);
  assert.match(warning, /\*\*Replaces 1 resource\*\*/);
  assert.match(warning, /Gone.*workflow/);
  assert.match(details, /- main\/Gone \(table, gqlPermission\)/);
  assert.match(details, /- main\/Gone \(workflow\)/);
  assert.match(details, /± repro-auth\/web \(oauth2Client\)/);
  assert.match(details, /Plan: 0 to create, 0 to update, 2 to delete, 1 to replace/);
  assert.match(details, /CLI stderr diagnostic/);
  assert.ok(summary.includes(text));
  assert.ok(log.includes(text));
  assert.doesNotMatch(details, /"summary":/);
});

test("supports old JSON plans without optional fields and shows no destructive warning for zero changes", async (t) => {
  const { comment } = await runPresentation(t, { stdout: planJson() });
  assert.doesNotMatch(comment, /\[!WARNING\]/);
  assert.match(comment, /Plan: 0 to create, 0 to update, 0 to delete/);
});

test("warns about deletions of an old JSON plan that has no summary", async (t) => {
  const stdout = JSON.stringify({ changes: [gone] }) + "\n";
  const { comment } = await runPresentation(t, { stdout });
  assert.match(comment, /Deletes 1 resource/);
  assert.match(comment, /`main\/Gone`/);
  assert.match(comment, /Plan: 0 to create, 0 to update, 1 to delete/);
});

test("renders newer JSON fields when present", async (t) => {
  const { comment } = await runPresentation(t, { stdout: planJson([{ ...gone, action: "update", forcedBySdkVersion: true }], {
    summary: { create: 0, update: 1, delete: 0, replace: 0, forcedBySdkVersion: 1, labelRefreshes: 2 },
    warnings: [{ type: "skippedSecret", name: "private-key" }, { type: "migrationNotice", message: "Run the data migration first" }],
    conflicts: [{ resourceType: "application", name: "billing", currentOwner: "another-app" }],
    takeovers: [{ resourceType: "workflow", name: "ship", action: "delete", currentOwner: "legacy" }],
    notes: [{ name: "example.test", message: "No change" }],
    pendingDeployedHooks: [{ pluginId: "after", application: "billing" }],
  }) });
  for (const line of ["private-key", "migrationNotice Run the data migration first", "billing — owned by another-app", "delete workflow ship legacy",
    "example.test — No change", "billing / after", "1 forced by SDK version", "2 to refresh labels"]) {
    assert.ok(comment.includes(line), line);
  }
});

test("shows unreadable successful output without inventing a zero-change plan or rerunning", async (t) => {
  const { comment, exitCode } = await runPresentation(t, { stdout: "No JSON record\n" });
  assert.match(comment, /\[!WARNING\]/);
  assert.match(comment, /Could not read the JSON plan/);
  assert.doesNotMatch(comment, /0 to delete/);
  assert.equal(exitCode, "0");
});

test("preserves the failed dry-run code, stdout, and stderr without a destructive warning", async (t) => {
  const { comment, exitCode } = await runPresentation(t, { stdout: "before failure\n", stderr: "CLI error\n", status: 3 });
  assert.match(comment, /❌.*Tailor Platform Plan/);
  assert.match(comment, /exit code: 3/);
  assert.match(comment, /before failure\nCLI error/);
  assert.doesNotMatch(comment, /\[!WARNING\]/);
  assert.equal(exitCode, "3");
});

test("uses the JSON summary counts without guessing names when the list is incomplete", async (t) => {
  const summary = { create: 0, update: 0, delete: 3, replace: 0 };
  const { comment } = await runPresentation(t, { stdout: planJson([gone], { summary }) });
  const [warning] = comment.split("<details>");
  assert.match(warning, /Deletes 3 resources/);
  assert.doesNotMatch(warning, /main\/Gone/);
  assert.match(comment, /3 to delete/);
});

test("caps names in the warning and truncates the PR details without truncating the step summary or the artifact", async (t) => {
  const changes = Array.from({ length: 60 }, (_, index) => [
    { ...gone, name: `${"t".repeat(65)}${index}` },
    { ...web, name: `${"w".repeat(65)}${index}` },
  ]).flat();
  const gh = await artifactGh(t);
  const { comment, summary, text } = await runPresentation(
    t,
    { stdout: `${"x".repeat(70000)}\n${planJson(changes)}` },
    artifactEnv(gh),
  );
  assert.ok(comment.length < 65536, `${comment.length} characters`);
  assert.match(comment, /\*\*Deletes 60 resources\*\*/);
  assert.match(comment, /…and 10 more in the plan output/);
  assert.equal(comment.match(/^> - `/gm).length, 100);
  assert.match(comment, /output truncated/);
  assert.doesNotMatch(summary, /output truncated/);
  const { body } = await gh.payload();
  assert.ok(body.includes(text));
  assert.doesNotMatch(body, /output truncated/);
});

test("publishes the plan to the pull request's Artifacts tab for the head commit and links it below the comment's plan", async (t) => {
  const gh = await artifactGh(t);
  const runnerTemp = await createFixture(t);
  const { comment, text } = await runPresentation(t, { stdout: planJson([gone]) }, artifactEnv(gh, { RUNNER_TEMP: runnerTemp, TMPDIR: runnerTemp }));
  assert.deepEqual(await fs.readdir(runnerTemp), []);
  const calls = await gh.calls();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 7), [
    "api", "--method", "PUT", "-H", "X-GitHub-Api-Version: 2026-03-10",
    "repos/owner/repo/pulls/42/artifacts/plan%20stg", "--input",
  ]);
  const payload = await gh.payload();
  assert.equal(payload.type, "generic");
  assert.equal(payload.commit_oid, "deadbeef");
  assert.match(payload.body, /^### ✅ Tailor Platform Plan \(stg\)\n\n> \[!WARNING\]\n> \*\*Deletes 1 resource\*\*/);
  assert.match(comment, /^<!-- tailor-plan: stg -->\n### ✅ Tailor Platform Plan \(stg\)\n\n> \[!WARNING\]\n> \*\*Deletes 1 resource\*\*/);
  assert.ok(payload.body.includes(`\`\`\`\n${text}\n\`\`\``));
  assert.match(comment, /<details>[\s\S]*main\/Gone[\s\S]*<\/details>/);
  assert.match(comment, /<\/details>\n\n\[Full plan in the Artifacts tab\]\(https:\/\/github\.com\/owner\/repo\/pull\/42\/artifacts\/7\)$/);
});

test("keeps the comment without a link and warns when the artifact cannot be published", async (t) => {
  const gh = await artifactGh(t, { status: 1 });
  const { comment, commentLog } = await runPresentation(t, { stdout: planJson([gone]) }, artifactEnv(gh));
  assert.match(commentLog, /^::warning::Could not publish plan stg to the pull request's Artifacts tab/m);
  assert.match(comment, /<\/details>$/);
  assert.doesNotMatch(comment, /Artifacts tab/);
});

test("publishes no artifact unless pr-artifact is true", async (t) => {
  const gh = await artifactGh(t);
  const { comment } = await runPresentation(t, { stdout: planJson() }, artifactEnv(gh, { PR_ARTIFACT: "false" }));
  assert.deepEqual(await gh.calls(), []);
  assert.doesNotMatch(comment, /Artifacts tab/);
});

test("passes pr-artifact, the pull request number, and the head commit to the comment step", () => {
  assert.equal(commentStep.env.PR_ARTIFACT, "${{ inputs.pr-artifact }}");
  assert.equal(commentStep.env.PR_HEAD_SHA, "${{ github.event.pull_request.head.sha }}");
  assert.equal(commentStep.env.PR_NUMBER, "${{ github.event.pull_request.number }}");
  assert.equal(action.inputs["pr-artifact"].default, "false");
});

test("runs the JSON dry-run against the planned workspace from the project directory", () => {
  assert.equal(dryRunStep["working-directory"], "${{ inputs.working-directory }}");
  assert.equal(dryRunStep.env.TAILOR_PLATFORM_WORKSPACE_ID, "${{ inputs.workspace-id }}");
});

test("builds the comment without a project directory or workspace, since it no longer runs tailor", () => {
  assert.equal(commentStep["working-directory"], undefined);
  assert.equal(commentStep.env.TAILOR_PLATFORM_WORKSPACE_ID, undefined);
});

test("takes the warning from the dry-run output without checking the exit code a second time", () => {
  assert.match(commentStep.run, /^WARNING="\$PLAN_WARNING"$/m);
  assert.doesNotMatch(commentStep.run, /WARNING=""/);
});

test("fails the job for a failed plan only", async () => {
  await runStep(failStep, { PATH: process.env.PATH, DRY_RUN_EXIT_CODE: "0" });
  await assert.rejects(runStep(failStep, { PATH: process.env.PATH, DRY_RUN_EXIT_CODE: "3" }), { code: 3 });
});
