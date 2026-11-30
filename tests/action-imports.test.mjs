import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const executeFile = promisify(execFile);
const specifierPattern = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"'\n]+)["']/g;

function importSpecifiers(source) {
  return [...source.matchAll(specifierPattern)].map((match) => match[1]);
}

test("importSpecifiers finds static, side-effect and dynamic imports, re-exports and require calls", () => {
  const source = [
    "import {",
    "  parse,",
    '} from "yaml";',
    "import 'side-effect';",
    'export { x } from "./x.mjs";',
    'const lazy = await import("lazy");',
    'const fs = require("node:fs");',
    'const bytes = Buffer.from("not-a-specifier");',
  ].join("\n");
  assert.deepEqual(importSpecifiers(source), ["yaml", "side-effect", "./x.mjs", "lazy", "node:fs"]);
});

test("action scripts import only Node built-ins and relative paths, since actions run them without pnpm install", async () => {
  const { stdout } = await executeFile("git", ["ls-files", "-z", "--", "*.mjs"], { cwd: repositoryRoot });
  const scripts = stdout
    .split("\0")
    .filter((file) => file && !file.endsWith(".test.mjs") && !file.startsWith("tests/"));
  assert.ok(scripts.includes("lockfile-audit-fix/lockfile-audit-fix.mjs"));

  const external = [];
  for (const script of scripts) {
    const source = await fs.readFile(path.join(repositoryRoot, script), "utf8");
    for (const specifier of importSpecifiers(source)) {
      if (!/^(?:node:|\.\.?\/)/.test(specifier)) external.push(`${script}: ${specifier}`);
    }
  }
  assert.deepEqual(external, []);
});
