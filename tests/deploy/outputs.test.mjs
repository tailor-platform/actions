import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse } from "yaml";

const execute = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const actions = ["deploy", "preview-deploy"];
const web = { name: "web", url: "https://web.example.com" };
const deployed = {
  summary: { create: 1 },
  status: "applied",
  workspaceId: "workspace-123",
  applications: [{
    name: "backend",
    url: "https://backend.example.com/query",
    aiGateways: [],
    staticWebsites: { "default-web": { name: "default-web", url: "https://default-web.example.com" } },
    auth: { namespace: "auth", oauth2Clients: [{ name: "default", clientId: "client-id" }] },
  }],
  deployedHooks: [{ pluginId: "@tailor-platform/frontend", outputs: { frontends: [] } }],
};

const deployArguments = ["tailor", "deploy", "--yes", "--json"];

function parseOutputs(source) {
  const outputs = {};
  const lines = source.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (let index = 0; index < lines.length; index += 1) {
    const multiline = lines[index].match(/^([\w-]+)<<(.+)$/);
    if (multiline) {
      const end = lines.indexOf(multiline[2], index + 1);
      assert.notEqual(end, -1, `unterminated ${multiline[1]} output`);
      outputs[multiline[1]] = lines.slice(index + 1, end).join("\n");
      index = end;
      continue;
    }
    const single = lines[index].match(/^([\w-]+)=(.*)$/);
    assert.ok(single, `malformed output line: ${lines[index]}`);
    outputs[single[1]] = single[2];
  }
  return outputs;
}

async function runDeploy(context, actionName, options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "deploy-outputs-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const project = path.join(directory, "project with spaces");
  await mkdir(project);
  const runner = path.join(directory, "runner.mjs");
  const outputFile = path.join(directory, "output");
  const callsFile = path.join(directory, "calls");
  await writeFile(outputFile, "");
  await writeFile(callsFile, "");
  await writeFile(runner, `
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.MOCK_CALLS, JSON.stringify({
  args,
  cwd: process.cwd(),
  workspace: process.env.TAILOR_PLATFORM_WORKSPACE_ID,
  config: process.env.TAILOR_CONFIG_PATH,
}) + "\\n");
if (args[0] !== "tailor") process.exit(2);
if (args[1] === "deploy") {
  if (args.includes("--json") && process.env.MOCK_DEPLOY_RAW !== undefined) {
    process.stdout.write(process.env.MOCK_DEPLOY_RAW + "\\n");
  } else if (args.includes("--json")) {
    process.stdout.write((process.env.MOCK_DEPLOY_JSON ?? '{"status":"applied"}') + "\\n");
  } else {
    process.stdout.write("Deployment complete (SDK without hook outputs)\\n");
  }
  process.exit(Number(process.env.MOCK_DEPLOY_STATUS));
}
if (args[1] === "show") {
  process.stdout.write(process.env.MOCK_SHOW_JSON);
  process.exit(Number(process.env.MOCK_SHOW_STATUS));
}
if (args[1] === "workspace" && args[2] === "app" && args[3] === "list") {
  process.stdout.write(process.env.MOCK_APPLICATIONS_JSON);
  process.exit(Number(process.env.MOCK_APP_LIST_STATUS));
}
if (args[1] === "staticwebsite" && args[2] === "list") {
  process.stdout.write(process.env.MOCK_WEBSITES_JSON);
  process.exit(Number(process.env.MOCK_LIST_STATUS));
}
process.exit(2);
`);

  const action = parse(await readFile(path.join(repositoryRoot, actionName, "action.yaml"), "utf8"));
  const frontendStep = action.runs.steps.find((step) => step.id === "frontends");
  assert.equal(frontendStep["working-directory"], "${{ inputs.working-directory }}");
  assert.equal(frontendStep.env.TAILOR_PLATFORM_WORKSPACE_ID, actionName === "preview-deploy"
    ? "${{ steps.workspace.outputs.workspace-id }}"
    : "${{ inputs.workspace-id }}");
  const deployStep = action.runs.steps.find((step) => step.id === "deploy");
  assert.equal(deployStep["working-directory"], frontendStep["working-directory"]);
  assert.equal(deployStep.env.TAILOR_PLATFORM_WORKSPACE_ID, frontendStep.env.TAILOR_PLATFORM_WORKSPACE_ID);
  assert.equal(deployStep.run, 'bash "$GITHUB_ACTION_PATH/../_internal/lib/deploy.sh"');
  const deploySteps = [deployStep];
  const applicationStep = action.runs.steps.find((step) => step.id === "applications");
  if (applicationStep) {
    assert.equal(applicationStep["working-directory"], "${{ inputs.working-directory }}");
    assert.equal(applicationStep.env.TAILOR_PLATFORM_WORKSPACE_ID, frontendStep.env.TAILOR_PLATFORM_WORKSPACE_ID);
  }
  const script = [...deploySteps, ...(applicationStep ? [applicationStep] : []), frontendStep].map((step) => step.run).join("\n");
  const result = await execute("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
    cwd: project,
    env: {
      ...process.env,
      GITHUB_ACTION_PATH: path.join(repositoryRoot, actionName),
      TAILOR_RUN: `node ${runner}`,
      TAILOR_PLATFORM_CONSOLE_URL: options.consoleUrl ?? "",
      TAILOR_PLATFORM_URL: options.platformUrl ?? "",
      TAILOR_PLATFORM_WORKSPACE_ID: "workspace-123",
      TAILOR_CONFIG_PATH: options.config ?? "tailor.config.ts",
      GITHUB_OUTPUT: outputFile,
      MOCK_CALLS: callsFile,
      MOCK_DEPLOY_STATUS: String(options.deployStatus ?? 0),
      ...(options.deployJson === undefined ? {} : { MOCK_DEPLOY_JSON: JSON.stringify(options.deployJson) }),
      ...(options.deployRaw === undefined ? {} : { MOCK_DEPLOY_RAW: options.deployRaw }),
      MOCK_SHOW_JSON: JSON.stringify(options.show ?? { url: "https://backend.example.com/query" }),
      MOCK_SHOW_STATUS: String(options.showStatus ?? 0),
      MOCK_WEBSITES_JSON: options.rawJson ?? JSON.stringify(options.websites ?? []),
      MOCK_LIST_STATUS: String(options.listStatus ?? 0),
      MOCK_APPLICATIONS_JSON: options.applicationsRaw ?? JSON.stringify(options.applications ?? []),
      MOCK_APP_LIST_STATUS: String(options.appListStatus ?? 0),
    },
  }).then((result) => ({ ...result, code: 0 }), (error) => error);
  const output = await readFile(outputFile, "utf8");
  const outputs = parseOutputs(output);
  const calls = (await readFile(callsFile, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
  return { ...result, action, outputs, output, calls, project: await realpath(project) };
}

for (const actionName of actions) {
  test(`${actionName}: resolves all workspace sites after multi-config deployment`, async (context) => {
    const config = "apps/backend/tailor.config.ts, apps/admin/tailor.config.ts";
    const result = await runDeploy(context, actionName, {
      config,
      websites: [web, { name: "admin", url: "https://admin.example.com" },
        { name: "existing", url: "https://existing.example.com" }],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.outputs["frontend-urls"]), {
      web: web.url,
      admin: "https://admin.example.com",
      existing: "https://existing.example.com",
    });
    assert.equal(result.outputs["app-url"], "https://backend.example.com/query");
    assert.equal(result.action.outputs["frontend-urls"].value, "${{ steps.frontends.outputs.frontend-urls }}");
    assert.equal(result.action.outputs["app-url"].value, "${{ steps.deploy.outputs.app-url }}");
    assert.deepEqual(result.calls, [
      { args: deployArguments, cwd: result.project, workspace: "workspace-123", config },
      { args: ["tailor", "show", "--json"], cwd: result.project, workspace: "workspace-123", config },
      { args: ["tailor", "workspace", "app", "list", "--limit", "0", "--json"], cwd: result.project, workspace: "workspace-123", config },
      { args: ["tailor", "staticwebsite", "list", "--json"], cwd: result.project, workspace: "workspace-123", config },
    ]);
  });

  test(`${actionName}: returns {} when the workspace has no sites`, async (context) => {
    const result = await runDeploy(context, actionName);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.outputs["frontend-urls"], "{}");
  });

  test(`${actionName}: writes compact JSON without output injection`, async (context) => {
    const name = 'web\nforged-output=bad"';
    const url = 'https://web.example.com/?x="quoted"&y=1\nother=bad';
    const result = await runDeploy(context, actionName, { websites: [{ name, url }] });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(Object.keys(result.outputs).sort(), ["app-url", "app-urls", "console-urls", "frontend-urls", "result"]);
    assert.deepEqual(JSON.parse(result.outputs["frontend-urls"]), { [name]: url });
  });

  test(`${actionName}: publishes the tailor deploy --json result as it is`, async (context) => {
    const result = await runDeploy(context, actionName, { deployJson: deployed });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.outputs.result, JSON.stringify(deployed));
  });

  test(`${actionName}: publishes the result of an SDK that predates applications`, async (context) => {
    const older = { summary: {}, status: "applied" };
    const result = await runDeploy(context, actionName, { deployJson: older, websites: [web] });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.outputs.result, JSON.stringify(older));
    assert.deepEqual(JSON.parse(result.outputs["frontend-urls"]), { web: web.url });
  });

  test(`${actionName}: writes the result without output injection`, async (context) => {
    const url = 'https://web.example.com/?x="quoted"\nforged-output=bad';
    const hostile = { ...deployed, applications: [{ ...deployed.applications[0], url }] };
    const result = await runDeploy(context, actionName, { deployJson: hostile });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.outputs["forged-output"], undefined);
    assert.equal(JSON.parse(result.outputs.result).applications[0].url, url);
  });

  test(`${actionName}: publishes the result byte for byte, whatever its spacing and number format`, async (context) => {
    const raw = '{"status": "applied", "count": 1e3, "path": "a\\/b", "applications": []}';
    const result = await runDeploy(context, actionName, { deployRaw: raw });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.outputs.result, raw);
  });

  test(`${actionName}: still succeeds when the SDK prints more than the JSON object on stdout`, async (context) => {
    const raw = 'output of a deploy plugin\n{"status":"applied"}';
    const result = await runDeploy(context, actionName, { deployRaw: raw, websites: [web] });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.outputs.result, raw);
    assert.match(result.stdout, /^::warning title=tailor deploy::.*not a single JSON value/m);
    assert.equal(result.outputs["app-url"], "https://backend.example.com/query");
    assert.deepEqual(JSON.parse(result.outputs["frontend-urls"]), { web: web.url });
  });

  test(`${actionName}: keeps a line that looks like a delimiter and a line that looks like an output inside the result`, async (context) => {
    const raw = '{"status":"applied"}\nEOF\nforged-output=bad';
    const result = await runDeploy(context, actionName, { deployRaw: raw });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.outputs.result, raw);
    assert.equal(result.outputs["forged-output"], undefined);
  });

  test(`${actionName}: warns when the SDK prints two JSON values`, async (context) => {
    const raw = '{"status":"applied"}\n{"status":"applied"}';
    const result = await runDeploy(context, actionName, { deployRaw: raw });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.outputs.result, raw);
    assert.match(result.stdout, /^::warning title=tailor deploy::.*not a single JSON value/m);
  });

  test(`${actionName}: does not warn when the SDK prints a single JSON object`, async (context) => {
    const result = await runDeploy(context, actionName, { deployJson: deployed });
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /::warning/);
  });

  test(`${actionName}: annotates the run with the exit code when the deployment fails, as --json suppresses the SDK's own annotation`, async (context) => {
    const result = await runDeploy(context, actionName, { deployStatus: 7 });
    assert.equal(result.code, 7);
    assert.match(result.stdout, /^::error title=tailor deploy::.*exit code 7/m);
    assert.equal(result.output, "");
  });

  test(`${actionName}: emits no annotation when the deployment succeeds`, async (context) => {
    const result = await runDeploy(context, actionName);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /::error/);
  });

  for (const [name, options] of [
    ["show fails", { showStatus: 1 }],
    ["show has no URL", { show: {} }],
    ["show URL is null", { show: { url: null } }],
  ]) {
    test(`${actionName}: resolves frontend URLs with empty app-url when ${name}`, async (context) => {
      const result = await runDeploy(context, actionName, { ...options, websites: [web] });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.outputs["app-url"], "");
      assert.deepEqual(JSON.parse(result.outputs["frontend-urls"]), { web: web.url });
    });
  }

  test(`${actionName}: does not query URLs after deployment fails`, async (context) => {
    const result = await runDeploy(context, actionName, { deployStatus: 7 });
    assert.equal(result.code, 7);
    assert.equal(result.output, "");
    assert.equal(result.calls.length, 1);
  });

  for (const [name, options] of [
    ["lookup fails", { listStatus: 7 }],
    ["list JSON is invalid", { rawJson: "not JSON" }],
    ["list JSON is empty", { rawJson: "" }],
  ]) {
    test(`${actionName}: fails without frontend-urls when ${name}`, async (context) => {
      const result = await runDeploy(context, actionName, options);
      assert.notEqual(result.code, 0);
      assert.equal(result.outputs["frontend-urls"], undefined);
      assert.equal(result.calls.length, 4);
    });
  }
}

test("public deploy actions publish the result of the deploy step", async () => {
  for (const name of ["deploy", "preview-deploy"]) {
    const action = parse(await readFile(path.join(repositoryRoot, name, "action.yaml"), "utf8"));
    assert.equal(action.outputs.result.value, "${{ steps.deploy.outputs.result }}", name);
    assert.match(action.outputs.result.description, /depends on the SDK version/, name);
  }
});

test("public workspace outputs retain their existing sources", async () => {
  const deploy = parse(await readFile(path.join(repositoryRoot, "deploy/action.yaml"), "utf8"));
  const preview = parse(await readFile(path.join(repositoryRoot, "preview-deploy/action.yaml"), "utf8"));
  assert.equal(deploy.outputs["workspace-id"].value, "${{ inputs.workspace-id }}");
  assert.equal(preview.outputs["workspace-id"].value, "${{ steps.workspace.outputs.workspace-id }}");
  assert.equal(preview.outputs["workspace-name"].value, "${{ steps.workspace.outputs.workspace-name }}");
});

for (const actionName of ["deploy", "preview-deploy"]) {
  test(`${actionName}: returns all workspace application URLs when multi-config show fails`, async (context) => {
    const result = await runDeploy(context, actionName, {
      config: "apps/core/tailor.config.ts,apps/portal/tailor.config.ts",
      showStatus: 1,
      applications: [
        { name: "core", domain: "core.example.com" },
        { name: "portal", domain: "portal.example.com" },
        { name: "existing", domain: "existing.example.com" },
      ],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.outputs["app-urls"] && JSON.parse(result.outputs["app-urls"]), {
      core: "https://core.example.com",
      portal: "https://portal.example.com",
      existing: "https://existing.example.com",
    });
    assert.equal(result.action.outputs["app-urls"].value, "${{ steps.applications.outputs.app-urls }}");
    assert.equal(result.outputs["app-url"], "");
  });

  test(`${actionName}: returns an empty application map for a workspace without applications`, async (context) => {
    const result = await runDeploy(context, actionName, { showStatus: 1 });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.outputs["app-urls"], "{}");
  });

  test(`${actionName}: keeps application URLs on one output line`, async (context) => {
    const name = 'core\nforged-output=bad"';
    const domain = 'core.example.com/?x="quoted"\nother=bad';
    const result = await runDeploy(context, actionName, { applications: [{ name, domain }] });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.outputs["app-urls"]), { [name]: `https://${domain}` });
    assert.equal(result.outputs["forged-output"], undefined);
    assert.deepEqual(Object.keys(result.outputs).sort(), ["app-url", "app-urls", "console-urls", "frontend-urls", "result"]);
  });

  for (const [name, options] of [
    ["application lookup fails", { appListStatus: 7 }],
    ["application JSON is invalid", { applicationsRaw: "not JSON" }],
    ["application JSON is empty", { applicationsRaw: "" }],
  ]) {
    test(`${actionName}: warns and returns an empty application map when ${name}`, async (context) => {
      const result = await runDeploy(context, actionName, options);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.outputs["app-urls"], "{}");
      assert.match(result.stdout, /::warning::Could not resolve application URLs/);
      assert.equal(result.outputs["frontend-urls"], "{}");
    });
  }
}

for (const actionName of ["deploy", "preview-deploy"]) {
  for (const [label, options, base] of [
    ["default", {}, "https://console.tailor.tech"],
    ["platform host", { platformUrl: "https://api.dev.example.com:8443/rpc" }, "https://console.dev.example.com:8443"],
    ["explicit override", { consoleUrl: "https://custom.example.com/root/", platformUrl: "invalid" }, "https://custom.example.com"],
  ]) {
    test(`${actionName}: builds console URLs with ${label} without another lookup`, async (context) => {
      const result = await runDeploy(context, actionName, { ...options, applications: [{ name: "core /?#", domain: "core.example.com" }] });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.outputs["console-urls"] ?? "null"), {
        "core /?#": `${base}/workspaces/workspace-123/services/applications/core%20%2F%3F%23`,
      });
      assert.equal(result.action.outputs["console-urls"].value, "${{ steps.applications.outputs.console-urls }}");
      assert.equal(result.calls.length, 4);
    });
  }
  for (const options of [{}, { appListStatus: 7 }, { consoleUrl: "invalid", applications: [{ name: "core", domain: "core.example.com" }] }]) {
    test(`${actionName}: returns empty console URLs for ${JSON.stringify(options)}`, async (context) => {
      const result = await runDeploy(context, actionName, options);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.outputs["console-urls"], "{}");
      if (options.consoleUrl) {
        assert.match(result.stdout, /::warning::Could not resolve console URLs/);
        assert.deepEqual(JSON.parse(result.outputs["app-urls"]), { core: "https://core.example.com" });
      }
    });
  }
}
