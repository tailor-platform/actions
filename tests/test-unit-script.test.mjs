import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const executeFile = promisify(execFile);

test("test:unit runs every test file except the checkouts actrun leaves under _build", async (t) => {
  const { scripts } = JSON.parse(await fs.readFile(path.join(repositoryRoot, "package.json"), "utf8"));
  assert.equal(typeof scripts["test:unit"], "string");

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "test-unit-script-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const files = {
    "root.test.mjs": "root",
    "action/action.test.mjs": "action",
    "tests/nested/nested.test.mjs": "nested",
    "_build/actrun/workspace/ws-1/action/action.test.mjs": "actrun-workspace",
  };
  for (const [file, name] of Object.entries(files)) {
    await fs.mkdir(path.join(directory, path.dirname(file)), { recursive: true });
    await fs.writeFile(
      path.join(directory, file),
      `import test from "node:test";\ntest(${JSON.stringify(`ran ${name}`)}, () => {});\n`,
    );
  }

  // A nested runner that inherits NODE_TEST_CONTEXT skips every file and still exits 0.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const { stdout } = await executeFile("sh", ["-c", scripts["test:unit"]], { cwd: directory, env });
  const ran = [...stdout.matchAll(/ran ([\w-]+)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(ran)].sort(), ["action", "nested", "root"]);
});
