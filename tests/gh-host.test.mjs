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
// gh sends GH_TOKEN only to github.com and *.ghe.com, and targets github.com unless GH_HOST names
// another host, so a step on GitHub Enterprise Server needs both GH_HOST and GH_ENTERPRISE_TOKEN.
const ghHostExport = (variable) => `export GH_HOST="\${${variable}#*://}"`;
const serverUrlExpression = "${{ github.server_url }}";
const ghTokenInput = "${{ inputs.github-token }}";
const ghCommandPattern = /(?:^|[\s;&|(])gh(?:\s|$)/;

function firstGhCommandLine(lines) {
  return lines.findIndex((line) => ghCommandPattern.test(line));
}

function ghHostExportLine(step, lines) {
  const variables = [
    "GITHUB_SERVER_URL",
    ...Object.keys(step.env ?? {}).filter((name) => step.env[name] === serverUrlExpression),
  ];
  return lines.findIndex((line) => variables.some((variable) => line.trim() === ghHostExport(variable)));
}

async function shippedActionFiles(directory = repositoryRoot) {
  const { stdout } = await executeFile("git", ["ls-files", "-z"], { cwd: directory });
  return stdout
    .split("\0")
    .filter((entry) => /(^|\/)action\.ya?ml$/.test(entry))
    .filter((entry) => !/^(\.github|node_modules|tests)\//.test(entry))
    .sort();
}

async function ghSteps() {
  const steps = [];
  for (const file of await shippedActionFiles()) {
    const action = parse(await fs.readFile(path.join(repositoryRoot, file), "utf8"));
    for (const step of action.runs?.steps ?? []) {
      if (typeof step.run !== "string") continue;
      const lines = step.run.split("\n").filter((line) => !line.trim().startsWith("#"));
      const firstGhLine = firstGhCommandLine(lines);
      if (firstGhLine === -1) continue;
      steps.push({ file, name: step.name ?? step.id, step, lines, firstGhLine });
    }
  }
  return steps;
}

function assertGhTokenEnv(step, label) {
  assert.equal(
    step.env?.GH_TOKEN,
    ghTokenInput,
    `${label} must pass inputs.github-token as GH_TOKEN`,
  );
  assert.equal(
    step.env?.GH_ENTERPRISE_TOKEN,
    ghTokenInput,
    `${label} must pass inputs.github-token as GH_ENTERPRISE_TOKEN`,
  );
}

async function sharedScripts() {
  const { stdout } = await executeFile("git", ["ls-files", "-z", "_internal/lib"], { cwd: repositoryRoot });
  const scripts = [];
  for (const file of stdout.split("\0").filter((entry) => entry.endsWith(".sh"))) {
    const lines = (await fs.readFile(path.join(repositoryRoot, file), "utf8")).split("\n").filter((line) => !line.trim().startsWith("#"));
    scripts.push({ file, lines, firstGhLine: firstGhCommandLine(lines) });
  }
  return scripts;
}

async function ghScripts() {
  return (await sharedScripts()).filter(({ firstGhLine }) => firstGhLine !== -1);
}

async function scriptsReachingGh() {
  const all = await sharedScripts();
  const reaching = all.filter(({ firstGhLine }) => firstGhLine !== -1);
  for (let grew = true; grew; ) {
    grew = false;
    for (const script of all) {
      const calls = reaching.some(({ file }) => script.lines.some((line) => line.includes(path.basename(file))));
      if (calls && !reaching.includes(script)) {
        reaching.push(script);
        grew = true;
      }
    }
  }
  return reaching;
}

async function stepsRunningScripts(scripts) {
  const steps = [];
  for (const file of await shippedActionFiles()) {
    const action = parse(await fs.readFile(path.join(repositoryRoot, file), "utf8"));
    for (const step of action.runs?.steps ?? []) {
      if (typeof step.run === "string" && scripts.some((script) => step.run.includes(path.basename(script.file)))) {
        steps.push({ file, name: step.name ?? step.id, step });
      }
    }
  }
  return steps;
}

test("every shared script that runs gh targets the workflow's own GitHub host", async () => {
  const scripts = await ghScripts();
  assert.ok(scripts.some(({ file }) => file === "_internal/lib/sticky-comment.sh"));
  for (const { file, lines, firstGhLine } of scripts) {
    const exportLine = ghHostExportLine({}, lines);
    assert.ok(
      exportLine !== -1 && exportLine < firstGhLine,
      `${file} must run \`${ghHostExport("GITHUB_SERVER_URL")}\` before its first gh command`,
    );
  }
});

test("every step that runs a shared script using gh passes the github-token input to it", async () => {
  const steps = await stepsRunningScripts(await scriptsReachingGh());
  const files = new Set(steps.map(({ file }) => file));
  for (const known of ["plan/action.yaml", "preview-comment/action.yaml", "preview-cleanup/action.yaml", "erd-schema-comment/action.yaml"]) {
    assert.ok(files.has(known), `expected ${known} to have a step that runs a shared script using gh`);
  }
  for (const { file, name, step } of steps) {
    assertGhTokenEnv(step, `${file} (${name})`);
  }
});

test("every step that runs gh targets the workflow's own GitHub host", async () => {
  const steps = await ghSteps();
  const files = new Set(steps.map(({ file }) => file));
  for (const known of [
    "erd-schema-preview/action.yaml",
    "preview-deploy/action.yaml",
  ]) {
    assert.ok(files.has(known), `expected ${known} to have a step that runs gh`);
  }

  for (const { file, name, step, lines, firstGhLine } of steps) {
    const label = `${file} (${name})`;
    assertGhTokenEnv(step, label);
    const exportLine = ghHostExportLine(step, lines);
    assert.ok(
      exportLine !== -1 && exportLine < firstGhLine,
      `${label} must run \`${ghHostExport("GITHUB_SERVER_URL")}\`, or the same for an env variable set to ${serverUrlExpression}, before its first gh command`,
    );
  }
});

test("accepts a GH_HOST export only from the workflow's server URL", () => {
  const lines = [ghHostExport("SERVER_URL")];
  assert.equal(ghHostExportLine({}, [ghHostExport("GITHUB_SERVER_URL")]), 0);
  assert.equal(ghHostExportLine({ env: { SERVER_URL: serverUrlExpression } }, lines), 0);
  assert.equal(ghHostExportLine({ env: { SERVER_URL: "${{ inputs.server-url }}" } }, lines), -1);
  assert.equal(ghHostExportLine({}, lines), -1);
});

test("rejects matching token variables that do not read the github-token input", () => {
  assert.throws(
    () =>
      assertGhTokenEnv(
        {
          env: {
            GH_TOKEN: "${{ inputs.missing-token }}",
            GH_ENTERPRISE_TOKEN: "${{ inputs.missing-token }}",
          },
        },
        "fixture",
      ),
    /inputs\.github-token/,
  );
});

test("discovers only action definitions tracked by Git", async (context) => {
  const temporaryRepository = await fs.mkdtemp(path.join(os.tmpdir(), "gh-host-"));
  context.after(() => fs.rm(temporaryRepository, { force: true, recursive: true }));

  await fs.mkdir(path.join(temporaryRepository, "tracked"), { recursive: true });
  await fs.mkdir(path.join(temporaryRepository, ".agent/worktrees/stale"), { recursive: true });
  await fs.writeFile(path.join(temporaryRepository, "tracked/action.yaml"), "runs:\n  steps: []\n");
  await fs.writeFile(
    path.join(temporaryRepository, ".agent/worktrees/stale/action.yaml"),
    "runs:\n  steps: []\n",
  );
  await executeFile("git", ["init", "--quiet"], { cwd: temporaryRepository });
  await executeFile("git", ["add", "tracked/action.yaml"], { cwd: temporaryRepository });

  assert.deepEqual(await shippedActionFiles(temporaryRepository), ["tracked/action.yaml"]);
});

test("detects gh commands with leading options or a continued subcommand", () => {
  for (const script of [
    'gh --repo "$GITHUB_REPOSITORY" api repos/acme/widgets',
    'gh -R "$GITHUB_REPOSITORY" api repos/acme/widgets',
    "gh \\\n  api repos/acme/widgets",
  ]) {
    assert.notEqual(firstGhCommandLine(script.split("\n")), -1, script);
  }
});

test("GH_HOST is the host of the server URL", async () => {
  for (const variable of ["GITHUB_SERVER_URL", "SERVER_URL"]) {
    for (const [serverUrl, host] of [
      ["https://github.com", "github.com"],
      ["https://ghes.example.com", "ghes.example.com"],
      ["https://octo.ghe.com", "octo.ghe.com"],
    ]) {
      const { stdout } = await executeFile(
        "bash",
        ["-c", `${ghHostExport(variable)}; printf '%s' "$GH_HOST"`],
        { env: { PATH: process.env.PATH, [variable]: serverUrl } },
      );
      assert.equal(stdout, host);
    }
  }
});
