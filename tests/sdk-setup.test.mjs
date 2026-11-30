import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const script = fileURLToPath(new URL("../_internal/lib/sdk-setup.sh", import.meta.url));
const credentials = { id: "client-id-value", secret: "client-secret-value" };

async function runSetup(context, packageManager) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sdk-setup-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  const project = path.join(directory, "project with spaces");
  await mkdir(bin);
  await mkdir(project);
  const callsFile = path.join(directory, "calls");
  const githubEnv = path.join(directory, "github-env");
  await writeFile(callsFile, "");
  await writeFile(githubEnv, "");
  for (const runner of ["pnpm", "yarn", "bunx", "npx"]) {
    await writeFile(
      path.join(bin, runner),
      `#!/usr/bin/env bash
printf '%s|' "$(basename "$0")" "$@" "$PWD" "$TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID" "$TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET" >> "$MOCK_CALLS"
printf '\\n' >> "$MOCK_CALLS"
`,
    );
    await chmod(path.join(bin, runner), 0o755);
  }
  const result = await execute("bash", ["--noprofile", "--norc", script], {
    cwd: project,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: directory,
      GITHUB_ENV: githubEnv,
      MOCK_CALLS: callsFile,
      PLATFORM_CLIENT_ID: credentials.id,
      PLATFORM_CLIENT_SECRET: credentials.secret,
      ...(packageManager === undefined ? {} : { PACKAGE_MANAGER: packageManager }),
    },
  }).then(
    (value) => ({ ...value, code: 0 }),
    (error) => error,
  );
  const calls = (await readFile(callsFile, "utf8")).split("\n").filter(Boolean);
  return { ...result, calls, githubEnv: await readFile(githubEnv, "utf8"), project: await realpath(project) };
}

test("masks both credentials before anything else is printed", async (context) => {
  const result = await runSetup(context, "pnpm");
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.stdout.split("\n").slice(0, 2), [`::add-mask::${credentials.id}`, `::add-mask::${credentials.secret}`]);
});

for (const [packageManager, tailorRun] of [
  ["pnpm", "pnpm exec"],
  ["yarn", "yarn"],
  ["bun", "bunx"],
  ["npm", "npx"],
  ["", "npx"],
  [undefined, "npx"],
]) {
  test(`package-manager ${JSON.stringify(packageManager)} exports TAILOR_RUN=${tailorRun} and logs in with it`, async (context) => {
    const result = await runSetup(context, packageManager);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.githubEnv, `TAILOR_RUN=${tailorRun}\n`);
    const [runner, ...runnerArguments] = tailorRun.split(" ");
    assert.deepEqual(result.calls, [
      [runner, ...runnerArguments, "tailor", "login", "--machine-user", result.project, credentials.id, credentials.secret, ""].join("|"),
    ]);
  });
}

test("rejects an unsupported package manager before logging in", async (context) => {
  const result = await runSetup(context, "deno");
  assert.notEqual(result.code, 0);
  assert.match(result.stdout, /::error::Unsupported package-manager 'deno' \(expected pnpm, npm, yarn, or bun\)/);
  assert.equal(result.githubEnv, "");
  assert.deepEqual(result.calls, []);
});
