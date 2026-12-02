import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { parse } from "yaml";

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
  await fs.writeFile(
    runner,
    `#!/bin/sh\nprintf '%s' "$FAKE_STDOUT"\nprintf '%s' "$FAKE_STDERR" >&2\nexit "$FAKE_STATUS"\n`,
    { mode: 0o755 },
  );
  const result = await runStep(dryRunStep, {
    PATH: process.env.PATH,
    TAILOR_RUN: runner,
    GITHUB_OUTPUT: path.join(fixture, "github-output"),
    FAKE_STDOUT: stdout,
    FAKE_STDERR: stderr,
    FAKE_STATUS: String(status),
  });
  return result.stdout;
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

test("prints the dry-run output, including the CLI's error annotation, to the job log when the dry-run fails", async (t) => {
  const log = await runDryRunStep(t, {
    stderr: [
      'Error [WORKSPACE_NOT_FOUND]: Workspace "ws" was not found.',
      '::error title=WORKSPACE_NOT_FOUND::Workspace "ws" was not found.',
      "",
    ].join("\n"),
    status: 1,
  });
  assert.match(log, /^Error \[WORKSPACE_NOT_FOUND\]: Workspace "ws" was not found\.$/m);
  assert.match(log, /^::error title=WORKSPACE_NOT_FOUND::/m);
});

test("prints the plan to the job log when the dry-run succeeds", async (t) => {
  const log = await runDryRunStep(t, { stdout: "+ TailorDB type: User\n" });
  assert.match(log, /^\+ TailorDB type: User$/m);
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
const planJson = (changes) => `${JSON.stringify({ summary: {}, changes, warnings: [], conflicts: [], notes: [] })}\n`;
const planText = (...summaries) =>
  ["TailorDB:", "  main:", "    - Gone (table, gqlPermission)", ...summaries].join("\n");
const summaryLine = (deletes, rest = "") => `Plan: 0 to create, 0 to update, ${deletes} to delete${rest}`;

async function runCommentStep(t, { text, exitCode = "0", stdout = "", status = 0 }) {
  const fixture = await createFixture(t);
  const runner = path.join(fixture, "run");
  const calls = path.join(fixture, "calls");
  const output = path.join(fixture, "github-output");
  await fs.writeFile(
    runner,
    `#!/bin/sh\necho "$TAILOR_PLATFORM_WORKSPACE_ID $*" >> "${calls}"\nprintf '%s' "$FAKE_STDOUT"\nexit "$FAKE_STATUS"\n`,
    { mode: 0o755 },
  );
  await runStep(commentStep, {
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    GITHUB_ACTION_PATH: path.join(repositoryRoot, "plan"),
    GITHUB_OUTPUT: output,
    TAILOR_RUN: `sh ${runner}`,
    TAILOR_PLATFORM_WORKSPACE_ID: "ws",
    WORKSPACE_ID: "ws",
    LABEL: "stg",
    WARNING: "from the caller's environment",
    DRY_RUN_OUTPUT: text,
    DRY_RUN_EXIT_CODE: exitCode,
    FAKE_STDOUT: stdout,
    FAKE_STATUS: String(status),
  });
  const [, , body] = (await fs.readFile(output, "utf8")).match(/^body<<(.+)\n([\s\S]*)\n\1\n$/m);
  const recorded = await fs.readFile(calls, "utf8").catch(() => "");
  return { body, calls: recorded.split("\n").filter(Boolean) };
}

const heading = (status) => `<!-- tailor-plan: stg -->\n### ${status} Tailor Platform Plan (stg)\n\n`;
const details = (text, exitCode = "0") =>
  `<details>\n<summary>Plan output (exit code: ${exitCode})</summary>\n\n\`\`\`\n${text}\n\`\`\`\n\n</details>`;
const withWarning = (lines, text) =>
  `${heading("✅")}${["[!WARNING]", ...lines].map((line) => `> ${line}`.trimEnd()).join("\n")}\n\n${details(text)}`;

test("warns above the folded details which resources a plan deletes", async (t) => {
  const text = planText(summaryLine(1));
  const { body, calls } = await runCommentStep(t, { text, stdout: planJson([gone, { ...gone, action: "update" }]) });
  assert.equal(body, withWarning(["**Deletes 1 resource**", "- `main/Gone` (table, gqlPermission)"], text));
  assert.deepEqual(calls, ["ws tailor deploy --dry-run --yes --json"]);
});

test("warns which resources a plan replaces", async (t) => {
  const text = planText(summaryLine(0, ", 1 to replace"));
  const { body } = await runCommentStep(t, { text, stdout: planJson([web]) });
  assert.equal(body, withWarning(["**Replaces 1 resource**", "- `repro-auth/web` (oauth2Client)"], text));
});

test("lists deletions and replacements separately, with the counts the plan has", async (t) => {
  const text = planText(summaryLine(2, ", 1 to replace"));
  const plain = { action: "delete", name: "helper" };
  const { body } = await runCommentStep(t, { text, stdout: planJson([web, gone, { ...plain, labels: [] }]) });
  assert.equal(
    body,
    withWarning(
      [
        "**Deletes 2 resources**",
        "- `main/Gone` (table, gqlPermission)",
        "- `helper`",
        "",
        "**Replaces 1 resource**",
        "- `repro-auth/web` (oauth2Client)",
      ],
      text,
    ),
  );
});

for (const [name, text] of [
  ["without deletions or replacements", planText(summaryLine(0))],
  [
    "whose updates are forced by the SDK version and whose labels are refreshed",
    planText("Plan: 0 to create, 12 to update (11 forced by SDK version), 0 to delete, 2 to refresh labels"),
  ],
  ["of several configs without deletions or replacements", planText(summaryLine(0), summaryLine(0))],
]) {
  test(`adds no warning and runs no second dry-run for a plan ${name}`, async (t) => {
    const { body, calls } = await runCommentStep(t, { text, stdout: planJson([gone]) });
    assert.equal(body, `${heading("✅")}${details(text)}`);
    assert.deepEqual(calls, []);
  });
}

for (const [name, summaries] of [
  ["only the first of several configs deletes", [summaryLine(1), summaryLine(0)]],
  ["only the last of several configs deletes", [summaryLine(0), summaryLine(1)]],
  ["the summary line has another form", ["Plan: nothing to see"]],
]) {
  test(`lists the resources when ${name}`, async (t) => {
    const { body } = await runCommentStep(t, { text: planText(...summaries), stdout: planJson([gone]) });
    assert.match(body, /^> - `main\/Gone` /m);
  });
}

test("lists the resources when the number of deletions ends in 0", async (t) => {
  const text = planText(summaryLine(10));
  const changes = Array.from({ length: 10 }, (_, index) => ({ ...gone, name: `T${index}` }));
  const { body, calls } = await runCommentStep(t, { text, stdout: planJson(changes) });
  assert.match(body, /^> \*\*Deletes 10 resources\*\*$/m);
  assert.equal(body.match(/^> - `/gm).length, 10);
  assert.deepEqual(calls, ["ws tailor deploy --dry-run --yes --json"]);
});

for (const [name, text, changes, warnings] of [
  [
    "lists fewer deletions",
    planText(summaryLine(1), summaryLine(2)),
    [gone],
    ["**Deletes 3 resources**"],
  ],
  [
    "omits a replacement but keeps the deletion count",
    planText(summaryLine(2, ", 1 to replace")),
    [gone, { ...gone, name: "Another" }],
    ["**Deletes 2 resources**", "", "**Replaces 1 resource**"],
  ],
  [
    "adds a deletion but keeps the replacement count",
    planText(summaryLine(0, ", 1 to replace")),
    [gone, web],
    ["**Replaces 1 resource**"],
  ],
]) {
  test(`warns with the counts of the text plan when the JSON dry-run ${name}`, async (t) => {
    const { body, calls } = await runCommentStep(t, { text, stdout: planJson(changes) });
    assert.equal(body, withWarning([...warnings, "", "Could not list their names. See the plan output."], text));
    assert.deepEqual(calls, ["ws tailor deploy --dry-run --yes --json"]);
  });
}

test("adds no warning when the summary line has another form and the plan deletes and replaces nothing", async (t) => {
  const text = planText("Plan: nothing to see");
  const { body } = await runCommentStep(t, { text, stdout: planJson([{ ...gone, action: "create" }]) });
  assert.equal(body, `${heading("✅")}${details(text)}`);
});

test("reads the plan between lines that are not the plan", async (t) => {
  const stdout = `yarn run v1.22.22\n[]\n{"foo":1}\n{"changes":1}\n${planJson([])}${planJson([gone])}Done in 1.23s.\n`;
  const { body } = await runCommentStep(t, { text: planText(summaryLine(1)), stdout });
  assert.match(body, /^> - `main\/Gone` /m);
});

for (const [name, result] of [
  ["fails", { stdout: planJson([gone]), status: 1 }],
  ["prints no plan", { stdout: "not a plan\n" }],
  ["lists no deletion or replacement", { stdout: planJson([]) }],
]) {
  test(`warns with the counts of the text plan when the JSON dry-run ${name}`, async (t) => {
    const text = planText(summaryLine(1), summaryLine(2, ", 1 to replace"));
    const { body } = await runCommentStep(t, { text, ...result });
    assert.equal(
      body,
      withWarning(
        [
          "**Deletes 3 resources**",
          "",
          "**Replaces 1 resource**",
          "",
          "Could not list their names. See the plan output.",
        ],
        text,
      ),
    );
  });
}

test("says it could not tell when neither the text nor the JSON dry-run gives the plan", async (t) => {
  const text = planText("Plan: nothing to see");
  const { body } = await runCommentStep(t, { text, status: 1 });
  assert.equal(
    body,
    withWarning(["Could not determine whether this plan deletes or replaces resources. See the plan output."], text),
  );
});

test("lists at most 50 resources per action and counts the rest", async (t) => {
  const changes = Array.from({ length: 52 }, (_, index) => ({ ...gone, name: `T${index}` }));
  const { body } = await runCommentStep(t, { text: planText(summaryLine(52)), stdout: planJson(changes) });
  assert.match(body, /^> \*\*Deletes 52 resources\*\*$/m);
  assert.equal(body.match(/^> - `/gm).length, 50);
  assert.match(body, /^> - …and 2 more in the plan output$/m);
});

test("keeps a long plan output and its warning within GitHub's comment limit", async (t) => {
  const text = `${"x".repeat(70000)}\n${summaryLine(60, ", 60 to replace")}`;
  const changes = Array.from({ length: 60 }, (_, index) => [
    { ...gone, name: `${"t".repeat(60)}${index}` },
    { ...web, name: `${"w".repeat(60)}${index}` },
  ]).flat();
  const { body } = await runCommentStep(t, { text, stdout: planJson(changes) });
  assert.ok(body.length < 65536, `${body.length} characters`);
  assert.match(body, /^> \*\*Deletes 60 resources\*\*$/m);
  assert.match(body, /output truncated/);
});

test("adds no warning to a failed plan", async (t) => {
  const { body, calls } = await runCommentStep(t, { text: planText(summaryLine(1)), exitCode: "1", stdout: planJson([gone]) });
  assert.equal(body, `${heading("❌")}${details(planText(summaryLine(1)), "1")}`);
  assert.deepEqual(calls, []);
});

test("runs the JSON dry-run against the planned workspace from the project directory", () => {
  assert.equal(commentStep["working-directory"], "${{ inputs.working-directory }}");
  assert.equal(commentStep.env.TAILOR_PLATFORM_WORKSPACE_ID, "${{ inputs.workspace-id }}");
});

test("fails the job for a failed plan only", async () => {
  await runStep(failStep, { PATH: process.env.PATH, DRY_RUN_EXIT_CODE: "0" });
  await assert.rejects(runStep(failStep, { PATH: process.env.PATH, DRY_RUN_EXIT_CODE: "3" }), { code: 3 });
});
