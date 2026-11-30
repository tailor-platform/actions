import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { parse } from "acorn";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const executeFile = promisify(execFile);

function importSpecifiers(source) {
  const specifiers = [];
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node?.type !== "string") return;
    const specifier = node.type === "CallExpression" && node.callee.name === "require" ? node.arguments[0] : node.source;
    if (specifier?.type === "Literal") specifiers.push(specifier.value);
    Object.values(node).forEach(visit);
  };
  visit(parse(source, { ecmaVersion: "latest", sourceType: "module" }));
  return specifiers;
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

test("importSpecifiers skips specifier-like text in comments, strings, templates and regex literals, but not in substitutions", () => {
  const source = [
    '// not from "yaml" at all',
    '/* import "block-comment" */',
    `const message = "copied from 'string-literal'";`,
    'const template = `import "template-literal"`;',
    'const pattern = /from "regex-literal"/;',
    'const nested = `${(await import("in-template")).default}`;',
  ].join("\n");
  assert.deepEqual(importSpecifiers(source), ["in-template"]);
});

test("action scripts import only Node built-ins and relative paths, since actions run them without pnpm install", async (t) => {
  const { stdout } = await executeFile("git", ["ls-files", "-z", "--", "*.mjs"], { cwd: repositoryRoot });
  const scripts = stdout
    .split("\0")
    .filter((file) => file && !file.endsWith(".test.mjs") && !file.startsWith("tests/"));
  assert.ok(scripts.includes("lockfile-audit-fix/lockfile-audit-fix.mjs"));

  for (const script of scripts) {
    await t.test(script, async () => {
      const source = await fs.readFile(path.join(repositoryRoot, script), "utf8");
      const external = importSpecifiers(source).filter((specifier) => !/^(?:node:|\.\.?\/)/.test(specifier));
      assert.deepEqual(external, []);
    });
  }
});
