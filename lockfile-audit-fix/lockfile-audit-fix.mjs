#!/usr/bin/env node

/**
 * Lockfile Audit Auto-fix
 *
 * Runs `pnpm audit --fix` against pnpm-lock.yaml and verifies the result
 * before keeping it, then reports what changed. Unlike lockfile-audit.mjs
 * (a regression-only gate meant to run on every PR), this is meant for a
 * standalone scheduled/dispatched workflow that clears pre-existing
 * advisories independent of any specific change — so a fix failing here
 * never blocks an unrelated PR.
 *
 * "update" mode patches vulnerable versions directly in the lockfile but can
 * silently stop short: a package with two advisories at different
 * patched-version thresholds gets bumped to the version that clears only the
 * first one, and an exactly-pinned dependency (`"minimist": "1.2.5"`, not a
 * range) can't be bumped at all this way. "override" mode reaches further,
 * but pnpm resolves the override into an installable lockfile only once
 * `pnpm install` actually runs afterward — and depending on whether the
 * repo already has a pnpm-workspace.yaml, that install can rewrite
 * workspace project lockfiles, pnpm-workspace.yaml (creating it if it
 * didn't exist), and package.json's `pnpm.overrides`. So: try update,
 * verify it installs cleanly and snapshot all of those files as a known-good
 * fallback (or the pristine originals, if even that fails), then try
 * override on top and roll back to the fallback snapshot — deleting
 * pnpm-workspace.yaml entirely if the fallback didn't have one — if
 * override leaves the result uninstallable.
 *
 * This action does not commit or open a pull request — pair it with a
 * caller-provided commit/PR step (e.g. tailor-platform/actions'
 * create-signed-pr) so the changeset-insertion point stays under the
 * caller's control.
 *
 * Outputs (via $GITHUB_OUTPUT):
 *   changed              - "true" if any workspace pnpm-lock.yaml,
 *                           pnpm-workspace.yaml, and/or package.json changed
 *   changed-files        - newline-separated repo-relative workspace files
 *                           to publish together after frozen verification
 *   runtime-deps-changed - "true" if any non-private package's runtime
 *                           (non-dev) dependencies changed, per
 *                           workspace lockfiles; devDependencies-only changes
 *                           and pnpm-workspace.yaml/package.json-overrides-only
 *                           changes don't affect consumers
 *   changed-names        - newline-separated names of packages whose
 *                           runtime dependencies changed
 *   summary              - markdown summary of fixed advisories,
 *                           for use as a PR body
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, unlinkSync, appendFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, isAbsolute, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

/**
 * `.advisories` is an object keyed by advisory ID in both npm's classic
 * audit format and pnpm's audit output (pnpm deliberately mirrors it), but
 * tolerate an array too rather than assume the shape.
 * @param {unknown} auditJson
 */
function advisoryList(auditJson) {
  const advisories = auditJson?.advisories ?? {};
  return Array.isArray(advisories) ? advisories : Object.values(advisories);
}

/** @param {unknown} auditJson */
function extractAdvisoryIds(auditJson) {
  return new Set(
    advisoryList(auditJson)
      .map((a) => a?.github_advisory_id)
      .filter((id) => typeof id === "string" && id.length > 0),
  );
}

/**
 * @param {Set<string>} beforeIds
 * @param {Set<string>} afterIds
 * @returns {string[]} advisory IDs present in beforeIds but not afterIds, sorted
 */
function findFixedAdvisoryIds(beforeIds, afterIds) {
  return [...beforeIds].filter((id) => !afterIds.has(id)).sort();
}

/**
 * @param {unknown} auditJson
 * @param {string} id
 */
function findAdvisoryById(auditJson, id) {
  return advisoryList(auditJson).find((a) => a?.github_advisory_id === id);
}

/** @param {unknown} advisory */
function formatAdvisoryLine(advisory) {
  if (!advisory) return null;
  const { github_advisory_id: id, title, module_name: moduleName, severity } = advisory;
  return `- [${id}](https://github.com/advisories/${id}): ${title} (\`${moduleName}\`, severity: ${severity})`;
}

/**
 * @param {unknown} beforeAuditJson
 * @param {string[]} fixedIds
 */
function formatAdvisoryLines(beforeAuditJson, fixedIds) {
  return fixedIds.map((id) => formatAdvisoryLine(findAdvisoryById(beforeAuditJson, id))).filter(Boolean);
}

/**
 * Unlike lockfile-audit's gate, a failed `pnpm audit` here (registry outage,
 * etc.) shouldn't block the fix itself — it only degrades the summary to
 * "advisory list unavailable".
 * @param {string} auditLevel
 * @param {string} cwd
 */
function runAuditSafe(auditLevel, cwd) {
  try {
    const output = execFileSync("pnpm", ["audit", `--audit-level=${auditLevel}`, "--json"], {
      cwd,
      encoding: "utf8",
      maxBuffer: 1024 * 1024 * 64,
    });
    return { report: JSON.parse(output), hasBlockingAdvisories: false };
  } catch (e) {
    // ENOENT means pnpm itself isn't on PATH — a workflow misconfiguration
    // (the caller forgot to set up pnpm), not a transient audit failure.
    // Swallowing that here would report a misleadingly clean "no
    // advisories" instead of failing loudly.
    if (e.code === "ENOENT") throw new Error(`pnpm not found: ${e.message}`);
    // pnpm audit exits non-zero merely because it found advisories; its JSON
    // report is still on stdout in that case.
    if (e.stdout) {
      try {
        const report = JSON.parse(e.stdout.toString());
        return { report, hasBlockingAdvisories: e.status === 1 && !report?.error && advisoryList(report).length > 0 };
      } catch {
        return { report: null, hasBlockingAdvisories: false };
      }
    }
    return { report: null, hasBlockingAdvisories: false };
  }
}

/**
 * `pnpm audit --fix` legitimately exits non-zero when advisories remain
 * unresolved after fixing what it can — that's expected, not a failure to
 * surface. The result is verified afterwards by an explicit `pnpm install`.
 * @param {"update" | "override"} mode
 * @param {string} cwd
 */
function runFix(mode, cwd) {
  try {
    execFileSync("pnpm", ["audit", "--fix", mode, "--ignore-registry-errors"], { cwd, stdio: "ignore" });
  } catch (e) {
    // Same ENOENT reasoning as runAuditSafe: a missing pnpm binary must
    // fail the action, not silently no-op into "changed=false".
    if (e.code === "ENOENT") throw new Error(`pnpm not found: ${e.message}`);
    // best-effort otherwise; the caller verifies installability separately
  }
}

/**
 * Parses a `pnpm.overrides` selector into its bare package name and version
 * range. `pnpm audit --fix override` only ever writes the plain
 * `<name>[@<range>]` form (never the nested `<parent>>child@<range>`
 * selector pnpm also supports for scoping an override to one dependency
 * path). The `>` that marks a nested selector always lives in the name
 * segment (before the last `@`) — unlike a `>`/`>=` range comparator, which
 * lives after it — so the name/range split happens first and only the name
 * half is checked, to avoid misreading a range like `>=3.0.0 <3.1.5` as
 * nested.
 * @param {string} selector
 */
function parseOverrideSelector(selector) {
  const atIndex = selector.startsWith("@") ? selector.indexOf("@", 1) : selector.indexOf("@");
  const name = atIndex === -1 ? selector : selector.slice(0, atIndex);
  const range = atIndex === -1 ? null : selector.slice(atIndex + 1);
  if (name.includes(">")) return { name: selector, range: null, nested: true };
  return { name, range, nested: false };
}

/**
 * Parses one of `pnpm audit --fix`'s own range shapes into a version
 * interval: `<X`, `<=X`, `>=X`, `>=X <Y`, `>=X <=Y`, or a bare `X` (exact
 * pin). Returns null for anything else (a prerelease/build-metadata tag, an
 * `||` union, ...) so the caller abstains rather than guesses.
 * @param {string | null} range
 * @returns {{lower: string|null, lowerIncl: boolean, upper: string|null, upperIncl: boolean} | null}
 */
function parseVersionInterval(range) {
  if (range == null) return { lower: null, lowerIncl: true, upper: null, upperIncl: true };
  let lower = null;
  let lowerIncl = true;
  let upper = null;
  let upperIncl = true;
  for (const token of range.trim().split(/\s+/)) {
    const m = token.match(/^(>=|>|<=|<)?(\d[\w.+-]*)$/);
    if (!m) return null;
    const [, op, version] = m;
    if (op === ">=") {
      lower = version;
      lowerIncl = true;
    } else if (op === ">") {
      lower = version;
      lowerIncl = false;
    } else if (op === "<=") {
      upper = version;
      upperIncl = true;
    } else if (op === "<") {
      upper = version;
      upperIncl = false;
    } else {
      // no operator: an exact pin is both its own lower and upper bound
      lower = version;
      lowerIncl = true;
      upper = version;
      upperIncl = true;
    }
  }
  return { lower, lowerIncl, upper, upperIncl };
}

/**
 * @param {string} version e.g. "3.1.18", "^18.2.5", "~1.2.3"
 * @returns {number[] | null} dotted numeric parts, or null when any part
 *   isn't a plain integer (a prerelease tag can't be compared numerically)
 */
function numericVersionParts(version) {
  const parts = version.replace(/^[\^~]/, "").split(".");
  return parts.every((p) => /^\d+$/.test(p)) ? parts.map(Number) : null;
}

/** @returns {number | null} -1/0/1, or null when either side can't be compared numerically */
function compareVersions(a, b) {
  const pa = numericVersionParts(a);
  const pb = numericVersionParts(b);
  if (!pa || !pb) return null;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * @param {ReturnType<typeof parseVersionInterval>} inner
 * @param {ReturnType<typeof parseVersionInterval>} outer
 * @returns {boolean} true if every version matching `inner` also matches `outer`
 */
function isIntervalSubset(inner, outer) {
  if (!inner || !outer) return false;
  if (outer.lower != null) {
    if (inner.lower == null) return false;
    const cmp = compareVersions(inner.lower, outer.lower);
    if (cmp === null || cmp < 0) return false;
    if (cmp === 0 && inner.lowerIncl && !outer.lowerIncl) return false;
  }
  if (outer.upper != null) {
    if (inner.upper == null) return false;
    const cmp = compareVersions(inner.upper, outer.upper);
    if (cmp === null || cmp > 0) return false;
    if (cmp === 0 && inner.upperIncl && !outer.upperIncl) return false;
  }
  return true;
}

/**
 * Collapses redundant `pnpm.overrides` entries that `pnpm audit --fix
 * override` accumulates across repeated runs: as GHSA advisory data for a
 * package gets revised (a wider vulnerable range published, a newer patched
 * version released), each run appends a brand-new `name@range: version`
 * selector rather than replacing the one it already wrote for that package,
 * so the override list only ever grows.
 *
 * An entry is dropped only when another surviving entry for the same bare
 * package name *dominates* it: that entry's range is a superset of the
 * dropped one's, and it pins to a version that's the same or newer — so
 * every package version the dropped entry would have matched is still
 * covered, at least as well, by the entry that remains. When two entries
 * have an equal range and version, the one earlier in the original list
 * wins (an arbitrary but stable tie-break — this never removes both). Any
 * nested selector, or any range/version this can't parse as a plain
 * numeric interval, is left untouched rather than guessed at.
 * @param {[string, string][]} entries in original file order
 * @returns {{survivors: [string, string][], removedKeys: string[]}}
 */
function dedupeOverrideEntries(entries) {
  const parsed = entries.map(([key, version], index) => ({
    key,
    version,
    index,
    ...parseOverrideSelector(key),
  }));

  const removed = new Set();
  for (const a of parsed) {
    if (a.nested) continue;
    const intervalA = parseVersionInterval(a.range);
    if (!intervalA) continue;

    const dominatedBy = parsed.find((b) => {
      if (b.key === a.key || b.nested || b.name !== a.name) return false;
      const intervalB = parseVersionInterval(b.range);
      if (!intervalB) return false;
      if (!isIntervalSubset(intervalA, intervalB)) return false;
      const versionCmp = compareVersions(a.version, b.version);
      if (versionCmp === null || versionCmp > 0) return false;
      // equal range and version: keep whichever entry is earlier in the file
      if (versionCmp === 0 && isIntervalSubset(intervalB, intervalA) && b.index > a.index) return false;
      return true;
    });
    if (dominatedBy) removed.add(a.key);
  }

  return {
    survivors: entries.filter(([key]) => !removed.has(key)),
    removedKeys: entries.map(([key]) => key).filter((key) => removed.has(key)),
  };
}

/**
 * Parses one line of pnpm-workspace.yaml's `overrides:` block into its raw
 * key and value. pnpm quotes a key when it starts with `@` (a plain YAML
 * scalar can't start with that character) but never quotes one that merely
 * contains range operators like `<`/`>=` mid-string, so both forms show up
 * across real entries; this unquotes either. Returns null for anything
 * that isn't a `key: value` line (a comment, a blank line, ...), which the
 * caller then leaves untouched.
 * @param {string} line
 * @returns {{key: string, value: string} | null}
 */
function parseOverrideLine(line) {
  if (/^\s*#/.test(line)) return null;
  const m = line.match(/^\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^:\s][^:]*?):\s*(.+?)\s*$/);
  if (!m) return null;
  let key = m[1];
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1);
  }
  return { key, value: m[2] };
}

/**
 * Finds the line range of a pnpm-workspace.yaml top-level `<key>:` block:
 * the line index of `<key>:` itself, and the exclusive end index where a
 * line returns to column 0 (the next top-level key). Blank lines inside the
 * block don't end it. `key` is always a fixed literal supplied by call
 * sites in this file, never external input, so building a RegExp from it is
 * safe.
 * @param {string[]} lines
 * @param {string} key
 * @returns {{headerIdx: number, endIdx: number} | null}
 */
function findTopLevelBlock(lines, key) {
  // A trailing `# ...` inline comment on the header line itself is valid
  // YAML and doesn't change the block's meaning, so it's tolerated the same
  // way renovate-policy-check.mjs's own header check does (a plain prefix
  // test, no end-of-line anchor at all).
  const headerRe = new RegExp(`^${key}\\s*:\\s*(#.*)?$`);
  const headerIdx = lines.findIndex((l) => headerRe.test(l));
  if (headerIdx === -1) return null;
  let endIdx = lines.length;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    if (lines[i].trim() === "") continue;
    // A column-0 `# ...` comment is valid YAML even between items of an
    // indented block (comments don't participate in the indentation
    // structure), so it doesn't end the block either — only a genuine
    // next top-level key does.
    if (/^#/.test(lines[i])) continue;
    // YAML also allows a block sequence's `-` items to sit at the same
    // column as their own key (unlike a mapping's key: value children,
    // which always need deeper indentation) — e.g.
    // `minimumReleaseAgeExclude:\n- foo@1.0.0`. The indicator must be
    // followed by whitespace (or end the line); `-feature: enabled` is a
    // valid plain mapping key and must still end the preceding block.
    if (/^-(?:\s|$)/.test(lines[i])) continue;
    if (!/^\s/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  return { headerIdx, endIdx };
}

/**
 * pnpm-workspace.yaml's `overrides:` block, specifically. See findTopLevelBlock.
 * @param {string[]} lines
 * @returns {{headerIdx: number, endIdx: number} | null}
 */
function findOverridesBlock(lines) {
  return findTopLevelBlock(lines, "overrides");
}

/**
 * Edits pnpm-workspace.yaml's `overrides:` block by deleting whole lines,
 * not by parsing/re-serializing the file with a YAML library: this action
 * runs via `node "${{ github.action_path }}/lockfile-audit-fix.mjs"` with
 * no install step for its own dependencies, so it can only rely on
 * Node's built-in modules (matching parseImporters above, which parses
 * pnpm-lock.yaml's importers block as raw indented text for the same
 * reason). Deleting matched lines outright also guarantees every
 * untouched line survives byte-for-byte, comments included.
 * @param {string} workspacePath
 * @returns {boolean} true if the file was rewritten
 */
function dedupeWorkspaceOverrides(workspacePath) {
  if (!existsSync(workspacePath)) return false;
  const lines = readFileSync(workspacePath, "utf8").split("\n");
  const block = findOverridesBlock(lines);
  if (!block) return false;

  const parsedLines = [];
  for (let i = block.headerIdx + 1; i < block.endIdx; i++) {
    const parsed = parseOverrideLine(lines[i]);
    if (parsed) parsedLines.push({ ...parsed, lineIndex: i });
  }
  if (parsedLines.length === 0) return false;

  const entries = parsedLines.map(({ key, value }) => [key, value]);
  const { removedKeys } = dedupeOverrideEntries(entries);
  if (removedKeys.length === 0) return false;

  // A removed entry's directly preceding comment lines (a plain note, or a
  // `# keep-override:` marker) describe that entry specifically — nothing
  // else can sit between a comment and the entry line it precedes, since a
  // blank line or another entry line would already have ended the run. Left
  // behind, such a comment would attach itself (in every other reader of
  // this file, including pruneOrphanedWorkspaceOverrides right after this
  // function runs) to whatever entry happens to follow it instead — a
  // `# keep-override:` marker orphaned this way would wrongly exempt an
  // unrelated, later entry from orphan-pruning.
  const removedKeySet = new Set(removedKeys);
  const removedIndexes = new Set();
  for (const { key, lineIndex } of parsedLines) {
    if (!removedKeySet.has(key)) continue;
    removedIndexes.add(lineIndex);
    for (let i = lineIndex - 1; i > block.headerIdx && /^\s*#/.test(lines[i]); i--) {
      removedIndexes.add(i);
    }
  }
  writeFileSync(workspacePath, lines.filter((_, i) => !removedIndexes.has(i)).join("\n"));
  return true;
}

/**
 * @param {string} packageJsonPath
 * @returns {boolean} true if the file was rewritten
 */
function dedupePackageJsonOverrides(packageJsonPath) {
  const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  const overrides = pkg.pnpm?.overrides;
  if (!overrides || typeof overrides !== "object") return false;

  const entries = Object.entries(overrides);
  const { survivors, removedKeys } = dedupeOverrideEntries(entries);
  if (removedKeys.length === 0) return false;

  pkg.pnpm.overrides = Object.fromEntries(survivors);
  writeFileSync(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`);
  return true;
}

/**
 * pnpm's dep-path syntax (`parent>child`) and range operators (`>=3.0.0`)
 * share the `>` character, so only the leading name segment is read here.
 * For a nested `parent>child` selector this resolves to `parent`, not
 * `child` — deliberately: this is a verbatim port of
 * tailor-platform/sdk's own `OVERRIDE_TARGET`/`overrideTargetName`, and its
 * own test (mirrored at pruneOrphanedOverrideEntries's "keeps an entry
 * reachable through a parent>child dep-path selector" below) keeps a
 * `parent>child` override whenever `parent` is present, even when `child`
 * itself doesn't appear in the lockfile at all. Determining whether `child`
 * is *actually* still a dependency of `parent` specifically would need real
 * dependency-graph traversal, not a text scan — out of scope for this
 * line-based, no-YAML-library port — so this errs toward keeping (a
 * `parent>child` override can go a while after `child` stops mattering to
 * `parent` without being flagged), the same direction every other check in
 * this file already errs toward.
 */
const OVERRIDE_TARGET = /^(?:@[^/@\s>]+\/)?[^@\s>]+/;

/**
 * A `# keep-override: <reason>` comment immediately above a
 * pnpm-workspace.yaml override entry opts it out of orphan-pruning — for a
 * pin intentionally placed ahead of the package actually landing in the
 * dependency tree.
 */
const KEEP_OVERRIDE_COMMENT = /^#\s*keep-override\s*:/i;

/**
 * @param {string} key a `pnpm.overrides`/`pnpm-workspace.yaml overrides:` key
 * @returns {string | null} the bare target package name, or null if unparsable
 */
function overrideTargetName(key) {
  const match = key.match(OVERRIDE_TARGET);
  return match ? match[0] : null;
}

/**
 * A `-` override intentionally keeps its target out of the dependency tree,
 * so target absence cannot be used as evidence that the override is orphaned.
 * @param {unknown} value
 */
function isRemovalOverride(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return /^(?:-|'-'|"-")(?:\s+#.*)?$/.test(trimmed);
}

/** @param {string[]} removedKeys */
function logPrunedOverrideKeys(removedKeys) {
  for (const key of removedKeys) {
    console.log(`Dropping orphaned override entry "${key}" (not in the dependency tree).`);
  }
}

/**
 * True if `name` appears anywhere in `haystack` (a pnpm-lock.yaml with its
 * own `overrides:` block excluded — see readLockfileOutsideOverrides) as any
 * of: a resolved package key/peer-dependency suffix (`name@version`), a bare
 * importer/workspace-link key (`name:` or `'@scope/name':` — the only form a
 * workspace link ever takes, since it gets no `packages:` entry to carry a
 * version), a pre-v6 (`lockfileVersion` 5.x and earlier) slash-delimited
 * package key (`/name/version:`), or a pre-v6 underscore-joined
 * peer-resolution suffix (`name@version_peer@peerVersion`) — verified
 * against real `pnpm@7` output, since this action doesn't require a minimum
 * pnpm/lockfile version and a caller could still be on one. Any mention
 * counts as present, so this only ever errs toward keeping an override
 * rather than dropping a live one. The leading boundary check is what keeps
 * a `uri` override from matching `fast-uri@3.1.4`. Pre-v6 slash-delimited
 * keys and underscore-joined peer suffixes are matched separately, so an
 * unscoped `foo` can't match the suffix of `@scope/foo` or `some_foo`.
 * @param {string} haystack
 * @param {string} name
 */
function isMentioned(haystack, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const currentOrBare = new RegExp(`(^|[^a-zA-Z0-9@._/-])${escaped}(@|["']?\\s*:)`, "m");
  const legacyPackageKey = new RegExp(`(^|\\s|["'])\\/${escaped}\\/`, "m");
  const legacyPeerSuffix = new RegExp(
    `(?:@|\\/|:\\s*)\\d+(?:\\.\\d+)+(?:[-+][0-9A-Za-z.-]+)?_${escaped}@`,
    "m",
  );
  return currentOrBare.test(haystack) || legacyPackageKey.test(haystack) || legacyPeerSuffix.test(haystack);
}

/**
 * True for a lockfile in the experimental `lockfile.format: v13` layout, a
 * JSON document with a trailing comma after every entry, which is also valid
 * YAML. The document's first character tells it apart from the block-style
 * YAML of lockfileVersion 9.0, whatever `lockfileVersion` it records.
 * @param {string} text
 * @returns {boolean}
 */
function isNextFormatLockfile(text) {
  return skipEnvDocument(text).trimStart().startsWith("{");
}

/**
 * With `packageManager` or `configDependencies` set, pnpm writes a separate
 * YAML document (`---` ... `---`) before the lockfile itself, in either
 * format. Returns the text after that document, or the text unchanged when
 * it doesn't start with one.
 * @param {string} text
 * @returns {string}
 */
function skipEnvDocument(text) {
  const lines = text.split("\n");
  if (lines[0].trimEnd() !== "---") return text;
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
  return end === -1 ? text : lines.slice(end + 1).join("\n");
}

/**
 * Removes the comma before each closing `}` or `]` so the document parses as
 * JSON. Only characters outside string literals are looked at, so a package
 * name or version containing `,}` is left alone.
 * @param {string} text
 * @returns {string}
 */
function stripTrailingCommas(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      const next = text.slice(i + 1).match(/^\s*([}\]])/);
      if (next) continue;
    }
    out += ch;
  }
  return out;
}

/**
 * @param {string} text
 * @returns {Record<string, any> | null} the parsed v13 document, or null when it isn't valid
 */
function parseNextFormatLockfile(text) {
  try {
    const parsed = JSON.parse(stripTrailingCommas(skipEnvDocument(text)));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Reads pnpm-lock.yaml with its own top-level `overrides:` block (a mirror
 * of pnpm-workspace.yaml's `overrides:`) excluded first — scanning the file
 * whole would make every override look "mentioned" off the back of its own
 * entry. Returns null when the file is missing or doesn't look like a real
 * lockfile, so callers abstain from pruning rather than act on a bad read.
 * `lockfileVersion:` (not `packages:`) is the sanity check: a workspace
 * whose external dependencies have all been removed (verified against a
 * real `pnpm install`) has pnpm omit the `packages:` key entirely, and
 * that's exactly the case this feature most needs to catch — the last
 * override's target left the tree along with everything else. This
 * deliberately diverges from tailor-platform/sdk's own
 * lockfile-audit-fix-normalize.mjs, which checks for `packages:` instead
 * and has a test asserting the opposite (abstain when it's absent); an
 * override can only exist in the first place because a package it once
 * targeted was in the tree, so "the tree emptied out entirely" is a real
 * (if narrow) path to an orphaned override, not just a lockfile that
 * doesn't look real.
 * @param {string} lockfilePath
 * @returns {string | null}
 */
function readLockfileOutsideOverrides(lockfilePath) {
  if (!existsSync(lockfilePath)) return null;
  const raw = readFileSync(lockfilePath, "utf8");
  if (isNextFormatLockfile(raw)) {
    const document = parseNextFormatLockfile(raw);
    if (!document || !("lockfileVersion" in document)) return null;
    if (document.settings) delete document.settings.overrides;
    return JSON.stringify(document, null, "\t");
  }
  const lines = raw.split("\n");
  if (!lines.some((l) => /^lockfileVersion\s*:/.test(l))) return null;
  const block = findOverridesBlock(lines);
  if (!block) return lines.join("\n");
  return [...lines.slice(0, block.headerIdx), ...lines.slice(block.endIdx)].join("\n");
}

/**
 * Finds the expected pnpm lockfile path for every project in the current
 * workspace. With `sharedWorkspaceLockfile: false`, each workspace project
 * has its own lockfile, so the root lockfile alone is not enough to decide
 * whether an override target is still in use. Asking pnpm for the project
 * list avoids treating lockfiles in unrelated nested fixtures as part of
 * the workspace.
 * @param {string} rootPath
 * @returns {string[]}
 */
function findPnpmLockfilePaths(rootPath) {
  const rootLockfilePath = join(rootPath, "pnpm-lock.yaml");
  const workspacePath = join(rootPath, "pnpm-workspace.yaml");
  if (!existsSync(workspacePath)) return [rootLockfilePath];

  const output = execFileSync("pnpm", ["list", "--recursive", "--depth", "-1", "--json"], {
    cwd: rootPath,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 64,
  });
  const projects = JSON.parse(output);
  if (!Array.isArray(projects)) throw new Error("pnpm list did not return a project array");

  const projectPaths = [
    rootPath,
    ...projects.map((project) => project?.path).filter((path) => typeof path === "string"),
  ];
  return [...new Set(projectPaths.map((path) => join(realpathSync(path), "pnpm-lock.yaml")))].sort();
}

/**
 * @param {string} rootPath
 * @returns {string[]}
 */
function findPnpmLockfiles(rootPath) {
  return findPnpmLockfilePaths(rootPath).filter(existsSync);
}

/**
 * @param {string} lockfilePath
 * @param {string[]} additionalLockfilePaths
 * @returns {string | null}
 */
function readAllLockfilesOutsideOverrides(lockfilePath, additionalLockfilePaths = []) {
  const texts = [];
  for (const path of new Set([lockfilePath, ...additionalLockfilePaths])) {
    const text = readLockfileOutsideOverrides(path);
    if (text === null) return null;
    texts.push(text);
  }
  return texts.join("\n");
}

/**
 * Drops `pnpm.overrides`/`pnpm-workspace.yaml overrides:` entries whose
 * target package is no longer mentioned anywhere in the dependency tree
 * (`lockfileText`, see readLockfileOutsideOverrides) — an override like that
 * protects nothing, since pnpm never resolves it into anything, yet nothing
 * else ever removes it, so the list only grows over time otherwise. Any
 * Removal overrides are also kept because the target's absence is their
 * intended effect. Any entry whose target name can't be parsed is left
 * untouched rather than guessed at.
 * @param {[string, string][]} entries
 * @param {string} lockfileText
 * @returns {{survivors: [string, string][], removedKeys: string[]}}
 */
function pruneOrphanedOverrideEntries(entries, lockfileText) {
  const survivors = [];
  const removedKeys = [];
  for (const [key, value] of entries) {
    const name = overrideTargetName(key);
    if (name && !isRemovalOverride(value) && !isMentioned(lockfileText, name)) {
      removedKeys.push(key);
      continue;
    }
    survivors.push([key, value]);
  }
  return { survivors, removedKeys };
}

/**
 * Prunes pnpm-workspace.yaml's `overrides:` block of entries whose target
 * package is no longer mentioned anywhere in the workspace lockfiles'
 * dependency tree — same line-deletion approach as dedupeWorkspaceOverrides, for the
 * same reason (no YAML library available). Unlike dedupeWorkspaceOverrides,
 * a dropped entry also takes any plain comment immediately above it with it
 * (that comment only ever explained the now-dead entry), except a
 * `# keep-override: <reason>` comment, which opts the entry out of pruning
 * entirely instead.
 * @param {string} workspacePath
 * @param {string} lockfilePath
 * @param {string[]} additionalLockfilePaths
 * @returns {boolean} true if the file was rewritten
 */
function pruneOrphanedWorkspaceOverrides(workspacePath, lockfilePath, additionalLockfilePaths = []) {
  if (!existsSync(workspacePath)) return false;
  const lines = readFileSync(workspacePath, "utf8").split("\n");
  const block = findOverridesBlock(lines);
  if (!block) return false;

  const lockfileText = readAllLockfilesOutsideOverrides(lockfilePath, additionalLockfilePaths);
  if (lockfileText === null) return false;

  const { headerIdx, endIdx } = block;
  const body = lines.slice(headerIdx + 1, endIdx);

  const kept = [];
  const removedKeys = [];
  let comments = [];
  for (const raw of body) {
    const trimmed = raw.trim();
    if (trimmed === "") {
      kept.push(...comments, raw);
      comments = [];
      continue;
    }
    if (trimmed.startsWith("#")) {
      comments.push(raw);
      continue;
    }
    const parsed = parseOverrideLine(raw);
    if (!parsed) {
      kept.push(...comments, raw);
      comments = [];
      continue;
    }
    const name = overrideTargetName(parsed.key);
    // Deliberately checks every comment directly above this entry, not just
    // the nearest one (unlike RENOVATE_SECURITY_COMMENT's hasMarker check
    // in annotateMinimumReleaseAgeExclude below): there's no external
    // checker whose "only the last pendingComment counts" parsing this has
    // to match, `# keep-override:` is this action's own convention, and
    // dedupeWorkspaceOverrides above already sweeps a removed entry's whole
    // comment block away with it, so a marker reaching this point always
    // precedes only the entry it was written for. Requiring it to be the
    // nearest line would make it easier to lose an intentional opt-out to
    // an added note, the opposite of this file's "err toward keeping"
    // stance elsewhere.
    const optedOut = comments.some((c) => KEEP_OVERRIDE_COMMENT.test(c.trim()));
    if (name && !optedOut && !isRemovalOverride(parsed.value) && !isMentioned(lockfileText, name)) {
      removedKeys.push(parsed.key);
      comments = [];
      continue;
    }
    kept.push(...comments, raw);
    comments = [];
  }
  kept.push(...comments);

  if (removedKeys.length === 0) return false;
  logPrunedOverrideKeys(removedKeys);

  // A childless `overrides:` parses as null rather than an empty map. pnpm
  // tolerates that, but the whole key is dropped along with its last entry
  // instead of relying on it. `kept` at this point is never comments that
  // belonged to a removed entry (those were dropped alongside it above) —
  // it's only ever a surviving entry's own lines, or a comment/blank that
  // reached the end of the block (or a blank line) with nothing following
  // it to attach to — so it's spliced back in either way, dropping only the
  // now-pointless `overrides:` header itself when no entry survived.
  const hasEntries = kept.some((l) => l.trim() !== "" && !l.trim().startsWith("#"));
  const newLines = hasEntries
    ? [...lines.slice(0, headerIdx + 1), ...kept, ...lines.slice(endIdx)]
    : [...lines.slice(0, headerIdx), ...kept, ...lines.slice(endIdx)];
  writeFileSync(workspacePath, newLines.join("\n"));
  return true;
}

/**
 * @param {string} packageJsonPath
 * @param {string} lockfilePath
 * @param {string[]} additionalLockfilePaths
 * @returns {boolean} true if the file was rewritten
 */
function pruneOrphanedPackageJsonOverrides(packageJsonPath, lockfilePath, additionalLockfilePaths = []) {
  const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  const overrides = pkg.pnpm?.overrides;
  if (!overrides || typeof overrides !== "object") return false;

  const lockfileText = readAllLockfilesOutsideOverrides(lockfilePath, additionalLockfilePaths);
  if (lockfileText === null) return false;

  const entries = Object.entries(overrides);
  const { survivors, removedKeys } = pruneOrphanedOverrideEntries(entries, lockfileText);
  if (removedKeys.length === 0) return false;
  logPrunedOverrideKeys(removedKeys);

  // An orphaned-only overrides object (unlike a deduped one, which always
  // keeps at least one survivor per package) can genuinely empty out
  // entirely — drop the now-pointless `pnpm.overrides` key (and a now-empty
  // `pnpm` object too) instead of leaving `pnpm.overrides: {}` behind.
  if (survivors.length === 0) {
    delete pkg.pnpm.overrides;
    if (Object.keys(pkg.pnpm).length === 0) delete pkg.pnpm;
  } else {
    pkg.pnpm.overrides = Object.fromEntries(survivors);
  }
  writeFileSync(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`);
  return true;
}

/**
 * A `# Renovate security update: <entry>` comment (case-insensitive, either
 * side of `:` may have extra whitespace) marks a `minimumReleaseAgeExclude`
 * entry as added through the normal automated flow, per
 * tailor-platform/sdk's `renovate-policy-check.mjs`.
 */
const RENOVATE_SECURITY_COMMENT = /^#\s*Renovate security update\s*:\s*(.+?)\s*$/i;

/**
 * Parses a `-` list item under pnpm-workspace.yaml's
 * `minimumReleaseAgeExclude:` block into its raw entry text, unquoting a
 * single- or double-quoted value if present (a scoped package name, `@`-led,
 * has to be quoted one way or the other in YAML) and dropping a trailing
 * inline `# ...` comment — for a quoted value, everything after the closing
 * quote is discarded outright (not just anything that happens to look like
 * a comment), matching YAML's own rule that nothing meaningful follows a
 * quoted scalar but whitespace and a comment. Returns null for anything
 * that isn't a `- <value>` line (a comment, a blank line, ...) or whose
 * quote never closes.
 * @param {string} line
 * @returns {string | null}
 */
function parseExcludeListItem(line) {
  const m = line.match(/^\s*-\s*(.*)$/);
  if (!m) return null;
  const rest = m[1];

  if (rest.startsWith('"') || rest.startsWith("'")) {
    const quote = rest[0];
    const closeIdx = rest.indexOf(quote, 1);
    return closeIdx === -1 ? null : rest.slice(1, closeIdx);
  }

  const commentIdx = rest.search(/\s#/);
  const value = (commentIdx === -1 ? rest : rest.slice(0, commentIdx)).trim();
  return value === "" ? null : value;
}

/**
 * Splits a `minimumReleaseAgeExclude` entry into its bare package name and
 * version, the same `name@version` shape `pnpm.overrides` keys use.
 * @param {string} entry
 * @returns {{name: string, version: string | null}} a null version means a
 *   bare name with no version pin
 */
function splitExcludeEntry(entry) {
  const atIndex = entry.startsWith("@") ? entry.indexOf("@", 1) : entry.indexOf("@");
  if (atIndex === -1) return { name: entry, version: null };
  return { name: entry.slice(0, atIndex), version: entry.slice(atIndex + 1) };
}

/**
 * Inserts a `# Renovate security update: <entry>` comment directly above
 * every version-pinned (`name@version`, where `version` starts with a
 * digit) pnpm-workspace.yaml `minimumReleaseAgeExclude` entry that doesn't
 * already have one. `pnpm audit --fix`/`pnpm install` write these bypass
 * entries with no comment at all, but tailor-platform/sdk's
 * `renovate-policy-check.mjs` (a separate, always-on CI check this action
 * doesn't run) requires this marker on every version-pinned entry as a sign
 * that the bypass was added through the normal automated flow rather than
 * by hand. A bare name entry (no version) is left untouched, since the
 * marker only makes sense for a version-specific bypass — and so is
 * `name@latest`/`name@^1.2.3` (a tag or range, not a version starting with
 * a digit): renovate-policy-check.mjs's own `versionPinned` check is
 * `/@\d/`, so a tag/range exclude was never subject to the marker
 * requirement in the first place, and marking one anyway would mislabel it
 * as an automated security update it isn't. Whether a marker is already present is decided
 * from only the nearest preceding comment line, matching
 * `renovate-policy-check.mjs`'s own check (it tracks a single
 * `pendingComment`, overwritten by each comment line in turn, so only the
 * one immediately above the entry counts) — a marker sitting behind some
 * other, more recent comment wouldn't satisfy that check either, so a new
 * marker is inserted as the new nearest comment in that case too, even
 * though an existing marker technically exists further up. Any existing
 * comment immediately above an entry is kept as-is — a plain, unrelated
 * comment is kept alongside the inserted marker rather than replaced.
 * @param {string} workspacePath
 * @returns {boolean} true if the file was rewritten
 */
function annotateMinimumReleaseAgeExclude(workspacePath) {
  if (!existsSync(workspacePath)) return false;
  const lines = readFileSync(workspacePath, "utf8").split("\n");
  const block = findTopLevelBlock(lines, "minimumReleaseAgeExclude");
  if (!block) return false;

  const { headerIdx, endIdx } = block;
  const body = lines.slice(headerIdx + 1, endIdx);

  const newBody = [];
  let comments = [];
  let changed = false;
  for (const raw of body) {
    const trimmed = raw.trim();
    if (trimmed === "") {
      newBody.push(...comments, raw);
      comments = [];
      continue;
    }
    if (trimmed.startsWith("#")) {
      comments.push(raw);
      continue;
    }
    const entry = parseExcludeListItem(raw);
    if (!entry) {
      newBody.push(...comments, raw);
      comments = [];
      continue;
    }
    const { version } = splitExcludeEntry(entry);
    // renovate-policy-check.mjs's own `versionPinned` check is `/@\d/` — it
    // only requires a marker when a digit immediately follows `@`, not
    // merely that some `@` is present. `foo@latest`/`foo@^1.2.3` aren't
    // "version-pinned" by that definition (a tag or range isn't a specific
    // just-published version to justify a minimumReleaseAge bypass for), so
    // matching it here avoids mislabeling one as an automated security
    // update the policy check never actually required a marker for.
    const isNumericVersion = version != null && /^\d/.test(version);
    const marker = comments[comments.length - 1]?.trim().match(RENOVATE_SECURITY_COMMENT);
    const hasMarker = marker?.[1] === entry;
    if (isNumericVersion && !hasMarker) {
      // Matches this entry's own leading whitespace (which may be empty,
      // for an indentationless `- foo@1.0.0` sequence item) rather than
      // hard-coding an indent, so the inserted comment lines up with it.
      const indent = raw.match(/^\s*/)[0];
      newBody.push(...comments, `${indent}# Renovate security update: ${entry}`, raw);
      changed = true;
    } else {
      newBody.push(...comments, raw);
    }
    comments = [];
  }
  newBody.push(...comments);

  if (!changed) return false;
  writeFileSync(workspacePath, [...lines.slice(0, headerIdx + 1), ...newBody, ...lines.slice(endIdx)].join("\n"));
  return true;
}

/**
 * A comment-only or blank line carries nothing an orphaned-empty workspace
 * scaffold check should count as "meaningful content" — the same standard
 * `pruneOrphanedWorkspaceOverrides` uses for its own "did the block empty
 * out" check.
 * @param {string} text
 */
function isYamlContentEmpty(text) {
  return !text.split("\n").some((l) => l.trim() !== "" && !l.trim().startsWith("#"));
}

/**
 * Deletes pnpm-workspace.yaml if this action invocation is the one that
 * created it (`originalWorkspaceText` — a snapshot taken before any fix
 * ran — is null) and it has since collapsed to nothing meaningful (no
 * actual YAML content — comment/blank lines don't count either), e.g.
 * override mode wrote the file solely to hold an override that
 * orphan-pruning then removed, potentially leaving a comment that survived
 * the removal (unattached to anything, per pruneOrphanedWorkspaceOverrides's
 * own trailing-comment handling) as the file's only remaining line. An
 * existing file is left alone even if it becomes blank, since a workspace
 * file's mere presence can matter to pnpm independently of its content (it
 * marks the workspace root) — only a file this run itself brought into
 * existence is safe to remove entirely, restoring the state from before
 * this run.
 * @param {string} workspacePath
 * @param {string | null} originalWorkspaceText
 * @returns {boolean} true if the file was deleted
 */
function pruneEmptyWorkspaceScaffold(workspacePath, originalWorkspaceText) {
  if (originalWorkspaceText !== null) return false;
  if (!existsSync(workspacePath)) return false;
  if (!isYamlContentEmpty(readFileSync(workspacePath, "utf8"))) return false;
  unlinkSync(workspacePath);
  return true;
}

/**
 * Explicit `--no-frozen-lockfile`, not just the absence of
 * `--frozen-lockfile`: pnpm auto-enables frozen mode whenever it sees
 * `CI=true` in the environment (true on every GitHub Actions runner by
 * default), and frozen mode's whole job is to REFUSE to touch the lockfile
 * when it doesn't already match package.json/pnpm-workspace.yaml — which is
 * guaranteed right after `pnpm audit --fix` just added an override neither
 * has resolved into the lockfile yet
 * (`ERR_PNPM_LOCKFILE_CONFIG_MISMATCH: Cannot proceed with the frozen
 * installation`). This install's actual job is the opposite: resolve that
 * fix into a consistent pnpm-lock.yaml. `--ignore-scripts` skips dependency
 * lifecycle scripts, which have no bearing on whether the lockfile itself
 * resolves and shouldn't run with this job's ambient permissions just to
 * verify that.
 *
 * Throws with pnpm's own output attached (truncated) so a caller's rollback
 * warning is actually diagnosable instead of just "it failed" — pnpm prints
 * some errors to stdout rather than stderr, so both are captured.
 *
 * A `minimumReleaseAgeExcludePrune: true` workspace setting causes pnpm to
 * also drop any `minimumReleaseAgeExclude` entry in pnpm-workspace.yaml
 * that it no longer needs, per the freshly-resolved lockfile (pnpm
 * >=11.22.0; a no-op on older pnpm, not an error) — but only on a real
 * re-resolution. `install` skips re-resolving (and so skips pruning)
 * whenever the lockfile is already "up to date" for
 * package.json/pnpm-workspace.yaml — the exact state a scheduled run with
 * no new advisory to fix leaves it in. The follow-up `dedupe` always
 * re-resolves, so it's what actually prunes a stale exclude entry in that
 * case.
 *
 * This has to be a workspace setting, not the `--config.<key>` CLI flag
 * the setting's own name suggests: pnpm's Rust v12 CLI deliberately left
 * `minimum-release-age-exclude-prune` off the allowlist of `--config.<key>`
 * tokens it re-applies after the yaml/env config layers load (pnpm/pnpm#13930),
 * so passing it on the command line is silently a no-op there — same for
 * the `PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE_PRUNE` env var, which reads
 * from the same excluded set. pnpm 11 has no such allowlist gap, so the
 * workspace-setting form works on both.
 * @param {string} cwd
 */
function verifyInstallable(cwd) {
  const opts = { cwd, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1024 * 1024 * 64 };
  const workspacePath = join(cwd, "pnpm-workspace.yaml");
  const hasExcludesToPrune =
    existsSync(workspacePath) && readFileSync(workspacePath, "utf8").includes("minimumReleaseAgeExclude");
  const restorePrune = hasExcludesToPrune ? enableMinimumReleaseAgeExcludePrune(workspacePath) : null;
  let step = "install";
  try {
    execFileSync("pnpm", ["install", "--no-frozen-lockfile", "--ignore-scripts"], opts);
    if (hasExcludesToPrune) {
      step = "dedupe";
      execFileSync("pnpm", ["dedupe", "--ignore-scripts"], opts);
    }
  } catch (e) {
    const output = [e.stdout, e.stderr]
      .map((s) => s?.toString().trim())
      .filter(Boolean)
      .join("\n")
      .slice(0, 2000);
    throw new Error(output ? `pnpm ${step} failed: ${output}` : `pnpm ${step} failed: ${e.message}`);
  } finally {
    restorePrune?.();
  }
}

/**
 * Inserts a top-level `minimumReleaseAgeExcludePrune: true` line so the
 * install/dedupe calls right after this actually prune, then hands back a
 * function that restores the file to its pre-insertion text — this
 * setting is only meaningful for the duration of this action's own
 * install/dedupe calls, not something it should leave behind as an
 * unrequested addition to the caller's declared policy. A no-op (returns
 * null) when the key is already present — quoted or not, explicit `false`
 * included: an explicit opt-out is the caller's call to make, not this
 * action's to override.
 *
 * Inserted after a leading YAML document-start marker (`---`), and after
 * any comment/directive lines ahead of it, rather than unconditionally at
 * byte 0: a workspace file that already opens with `---` would otherwise
 * gain a second one after the inserted line, splitting it into two YAML
 * documents that pnpm's single-document parser can reject or silently
 * only read the first (empty) one of.
 * @param {string} workspacePath
 * @returns {(() => void) | null}
 */
function enableMinimumReleaseAgeExcludePrune(workspacePath) {
  const original = readFileSync(workspacePath, "utf8");
  // Set aside a leading BOM before both the existing-key check and the
  // line-based insertion below: left in place, it sits directly ahead of
  // "minimumReleaseAgeExcludePrune" with no preceding newline for `^` (even
  // in multiline mode) to anchor on, so the check below would miss an
  // existing key and the insertion would strand the BOM mid-file once a
  // line lands ahead of it.
  const bom = original.startsWith("﻿") ? "﻿" : "";
  const body = bom ? original.slice(bom.length) : original;
  if (/^["']?minimumReleaseAgeExcludePrune["']?\s*:/m.test(body)) return null;

  const lines = body.split("\n");
  let insertAt = lines.findIndex((line) => !(line.trim() === "" || /^[#%]/.test(line.trim())));
  if (insertAt === -1) insertAt = lines.length;
  // A YAML document-start marker may carry a trailing comment
  // (`--- # config`); only `\s`/`#`/end-of-line after the dashes still
  // marks the start of the document, so this can't just compare to the
  // literal string "---".
  if (/^---(\s|#|$)/.test(lines[insertAt]?.trim() ?? "")) insertAt += 1;

  lines.splice(insertAt, 0, "minimumReleaseAgeExcludePrune: true");
  writeFileSync(workspacePath, bom + lines.join("\n"));
  // Strips the inserted line back out of whatever pnpm wrote, rather than
  // restoring the pre-insertion snapshot verbatim — the whole point of
  // inserting it was to let install/dedupe prune minimumReleaseAgeExclude
  // in place, and overwriting with the snapshot would discard that pruning
  // along with the inserted line. pnpm's own rewrite has never been
  // observed to add this key itself, so the line still present after the
  // fact is the one this function added.
  return () => {
    if (!existsSync(workspacePath)) return;
    const current = readFileSync(workspacePath, "utf8");
    // `﻿?` covers the one layout `^` in multiline mode can't reach on
    // its own: a BOM directly followed by the inserted line, with no `\n`
    // between them for `^` to anchor on.
    const stripped = current.replace(/^﻿?minimumReleaseAgeExcludePrune:.*\r?\n?/m, (m) =>
      m.startsWith("﻿") ? "﻿" : "",
    );
    if (stripped !== current) writeFileSync(workspacePath, stripped);
  };
}

/**
 * What v9 spells as the peer suffix of an importer's reference: the peer
 * bindings of the given `packages` entries (their own and those of every
 * snapshot) and, transitively, of each package those peers resolved to. v13
 * references carry no peer group, so a binding that only changed on a peer's
 * provider is found nowhere else. Each reachable entry is recorded once, so a
 * provider that many paths share costs one visit, and a cycle ends there.
 * @param {Record<string, any>} packages
 * @param {string[]} startKeys
 * @returns {Array<[string, unknown]>} the reachable entries' peer data, sorted by key
 */
function packagePeerFingerprint(packages, startKeys) {
  const visited = new Map();
  const pending = [...startKeys];
  while (pending.length > 0) {
    const key = pending.pop();
    const entry = packages[key];
    if (!entry || visited.has(key)) continue;
    visited.set(key, [entry.peerDependencies ?? null, entry.snapshots ?? null]);
    const groups = [entry.peerDependencies, ...(Array.isArray(entry.snapshots) ? entry.snapshots.map((snapshot) => snapshot?.peerDependencies) : [])];
    for (const group of groups) {
      if (!group || typeof group !== "object") continue;
      for (const [peerName, binding] of Object.entries(group)) {
        const version = typeof binding === "object" && binding !== null ? binding.version : null;
        if (typeof version !== "string") continue;
        pending.push(version.lastIndexOf("@") > 0 ? version : `${peerName}@${version}`);
      }
    }
  }
  return [...visited].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * An injected workspace dependency is written `{specifier: "workspace:*",
 * injected: true}` with no `version`: its package entry is keyed by the
 * workspace directory (`@x/b@file:packages/b`), which only the entry's own
 * key tells.
 * @param {unknown} entry
 * @returns {boolean}
 */
function isInjectedWithoutVersion(entry) {
  return typeof entry === "object" && entry !== null && entry.injected === true && entry.version === undefined;
}

/**
 * @param {string} name the dependency's name in the importer
 * @param {{specifier?: unknown}} entry
 * @returns {string} the injected package's own name: `workspace:real@*` names it when the dependency is an alias
 */
function injectedPackageName(name, entry) {
  const named = typeof entry.specifier === "string" ? entry.specifier.match(/^workspace:(@?[^@]+)@/) : null;
  return named ? named[1] : name;
}

/**
 * @param {Record<string, unknown>} packages
 * @param {string} packageName
 * @returns {string[]}
 */
function injectedPackageKeys(packages, packageName) {
  return Object.keys(packages).filter((key) => key.startsWith(`${packageName}@file:`));
}

/**
 * The package a catalog entry points at when its specifier is an npm alias:
 * `{specifier: "npm:react-dom@^18.2.0", version: "18.3.1"}` is `react-dom`,
 * while its `version` carries no name.
 * @param {unknown} catalogEntry
 * @returns {string | null}
 */
function catalogAliasTarget(catalogEntry) {
  const specifier = typeof catalogEntry === "object" && catalogEntry !== null ? catalogEntry.specifier : null;
  if (typeof specifier !== "string" || !specifier.startsWith("npm:")) return null;
  const target = specifier.slice("npm:".length);
  const at = target.lastIndexOf("@");
  return at > 0 ? target.slice(0, at) : target;
}

/**
 * The v13 counterpart of parseImporters: each project's `dependencies`
 * entries (never `devDependencies`) from the `projects` section. v13
 * references carry no peer suffix, so each entry is followed by the peer
 * bindings of the `packages` entry it resolves to; a change that v9 shows as
 * a new suffix on the importer's reference then still changes the text. A
 * `catalog:` entry is followed by the version its catalog records, which v9
 * shows as the importer's `version:`.
 * @param {string} text
 * @returns {Record<string, string>}
 */
function parseNextFormatImporters(text) {
  const document = parseNextFormatLockfile(text);
  const projects = document?.projects;
  if (!projects || typeof projects !== "object") return {};
  const packages = document.packages ?? {};
  const catalogs = document.settings?.catalogs ?? {};

  const importers = {};
  for (const [path, project] of Object.entries(projects)) {
    const dependencies = project?.dependencies;
    if (!dependencies || typeof dependencies !== "object") continue;
    importers[path] = Object.entries(dependencies)
      .map(([name, entry]) => {
        const specifier = typeof entry === "string" ? entry : entry?.specifier;
        const catalogName = typeof specifier === "string" && specifier.startsWith("catalog:") ? specifier.slice("catalog:".length) || "default" : null;
        const catalogEntry = catalogName === null ? null : (catalogs[catalogName]?.[name] ?? null);
        const catalogVersion = typeof catalogEntry === "string" ? catalogEntry : catalogEntry?.version;
        const impliedVersion = catalogName === null ? specifier : undefined;
        const resolvedVersion = typeof entry === "string" ? (catalogVersion ?? entry) : (entry?.version ?? catalogVersion ?? impliedVersion);
        const reference = typeof resolvedVersion === "string" ? resolvedVersion.replace(/^npm:/, "") : resolvedVersion;
        const packageName = catalogAliasTarget(catalogEntry) ?? name;
        const packageKey = typeof reference === "string" && reference.lastIndexOf("@") > 0 ? reference : `${packageName}@${reference}`;
        const startKeys = isInjectedWithoutVersion(entry) ? injectedPackageKeys(packages, injectedPackageName(name, entry)) : [packageKey];
        return JSON.stringify([name, entry, catalogEntry, packagePeerFingerprint(packages, startKeys)]);
      })
      .join("\n");
  }
  return importers;
}

/**
 * Parses pnpm-lock.yaml's per-importer `dependencies` blocks (never
 * `devDependencies`), keyed by importer path, as raw indented text — good
 * enough to diff without a full YAML parser.
 * @param {string} text
 * @returns {Record<string, string>}
 */
function parseImporters(text) {
  if (isNextFormatLockfile(text)) return parseNextFormatImporters(text);
  const lines = skipEnvDocument(text).split("\n");
  const importersIdx = lines.findIndex((l) => /^importers:\s*$/.test(l));
  if (importersIdx === -1) return {};

  const importers = {};
  let currentImporter = null;
  let currentSection = null;
  let sectionLines = [];

  const flush = () => {
    if (currentImporter && currentSection === "dependencies") {
      importers[currentImporter] = sectionLines.join("\n");
    }
    sectionLines = [];
  };

  for (let i = importersIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") continue;
    const indent = line.match(/^ */)[0].length;
    if (indent === 0) break; // back to top-level key, importers block ended

    if (indent === 2) {
      flush();
      currentImporter = line
        .trim()
        .replace(/:$/, "")
        .replace(/^["']|["']$/g, "");
      currentSection = null;
      continue;
    }
    if (indent === 4) {
      flush();
      currentSection = line.trim().replace(/:$/, "");
      continue;
    }
    if (currentSection === "dependencies") sectionLines.push(line);
  }
  flush();

  return importers;
}

/**
 * @param {string} importerPath
 * @param {string} cwd
 * @returns {{name?: string, private: boolean} | null}
 */
function readPackageMeta(importerPath, cwd) {
  const pkgPath = importerPath === "." ? join(cwd, "package.json") : join(cwd, importerPath, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    return { name: pkg.name, private: pkg.private === true };
  } catch {
    return null;
  }
}

/**
 * Packages in the same changeset "fixed" group always release together, so
 * a change to one is reported under the group's first (primary) package
 * name.
 * @param {string} cwd
 * @returns {(name: string) => string}
 */
function loadFixedGroupNormalizer(cwd) {
  const map = new Map();
  try {
    const config = JSON.parse(readFileSync(join(cwd, ".changeset", "config.json"), "utf8"));
    for (const group of config.fixed ?? []) {
      for (const name of group) map.set(name, group[0]);
    }
  } catch {
    // no config.json or no "fixed" groups — normalization is a no-op
  }
  return (name) => map.get(name) ?? name;
}

/**
 * @param {{beforeText: string, afterText: string, cwd: string}} args
 * @returns {string[]} sorted names of non-private packages whose runtime dependencies changed
 */
function diffRuntimeDeps({ beforeText, afterText, cwd }) {
  const beforeImporters = parseImporters(beforeText);
  const afterImporters = parseImporters(afterText);
  const formatChanged = isNextFormatLockfile(beforeText) !== isNextFormatLockfile(afterText);
  const paths = new Set([...Object.keys(beforeImporters), ...Object.keys(afterImporters)]);
  const normalize = loadFixedGroupNormalizer(cwd);
  const changedNames = new Set();

  for (const importerPath of paths) {
    const beforeDeps = beforeImporters[importerPath] ?? "";
    const afterDeps = afterImporters[importerPath] ?? "";
    if (formatChanged ? beforeDeps === "" && afterDeps === "" : beforeDeps === afterDeps) continue;

    const meta = readPackageMeta(importerPath, cwd);
    if (!meta || meta.private || !meta.name) continue;
    changedNames.add(normalize(meta.name));
  }

  return [...changedNames].sort();
}

/**
 * @param {unknown} beforeAudit
 * @param {unknown} afterAudit
 */
function buildSummary(beforeAudit, afterAudit) {
  const lines = ["Automated fix from `pnpm audit --fix`."];
  if (!beforeAudit || !afterAudit) {
    lines.push("", "(Advisory list unavailable — `pnpm audit` failed.)");
    return lines.join("\n");
  }

  const beforeIds = extractAdvisoryIds(beforeAudit);
  const afterIds = extractAdvisoryIds(afterAudit);
  const fixedIds = findFixedAdvisoryIds(beforeIds, afterIds);

  if (fixedIds.length > 0) {
    lines.push("", "Fixed advisories:");
    lines.push(...formatAdvisoryLines(beforeAudit, fixedIds));
  }
  return lines.join("\n");
}

/**
 * Only try the range forms `pnpm audit --fix` writes (`<X`, `<=X`, `>=X`,
 * `>=X <Y`, `>=X <=Y`) with an exact, `^` or `~` replacement version.
 * Nested selectors, alias targets, removal overrides, other range syntax and
 * entries marked `# keep-override:` are outside this pass.
 */
function workspaceRangeCandidates(text, selectedKeys) {
  const lines = text.split("\n");
  const block = findOverridesBlock(lines);
  if (!block) return { keys: [], values: new Map(), text };
  const candidates = new Map();
  const values = new Map();
  const seen = new Set();
  let comments = [];
  let indentation;
  for (let i = block.headerIdx + 1; i < block.endIdx; i++) {
    const line = lines[i];
    if (!line.trim()) {
      comments = [];
      continue;
    }
    if (line.trimStart().startsWith("#")) {
      comments.push(line);
      continue;
    }
    const parsed = parseOverrideLine(line);
    const indent = line.match(/^ +/)?.[0].length;
    // Do not attempt line edits on a block with unfamiliar YAML syntax.
    if (!parsed || !indent || (indentation && indent !== indentation) || seen.has(parsed.key)) return { keys: [], values: new Map(), text };
    indentation = indent;
    seen.add(parsed.key);
    const { name, range, nested } = parseOverrideSelector(parsed.key);
    const replacement = parsed.value.replace(/^(['"])(.*)\1$/, "$2");
    if (!comments.some((comment) => KEEP_OVERRIDE_COMMENT.test(comment.trim())) &&
        !nested && /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(name) &&
        /^(?:(?:>=|<=|<)\d+\.\d+\.\d+|>=\d+\.\d+\.\d+ <=?\d+\.\d+\.\d+)$/.test(range ?? "") &&
        /^[\^~]?\d+\.\d+\.\d+$/.test(replacement)) {
      candidates.set(parsed.key, { index: i, start: i - comments.length });
      values.set(parsed.key, replacement);
    }
    comments = [];
  }
  const keys = [...candidates.keys()];
  const selected = keys.filter((key) => selectedKeys?.has(key)).map((key) => candidates.get(key));
  const removed = new Set(selected.flatMap(({ index, start }) =>
    Array.from({ length: index - start + 1 }, (_, i) => start + i)));
  if (selected.length === seen.size && selected.length) {
    lines[block.headerIdx] = lines[block.headerIdx].replace(/:(\s*)(#.*)?$/, ": {}$1$2");
  }
  return { keys, values, text: lines.filter((_, index) => !removed.has(index)).join("\n") };
}

const DEFAULT_OVERRIDE_TRIAL_LIMIT = 8;

/**
 * Reads the `override-trial-limit` input. 0 disables the cleanup. A bad value
 * falls back to the default with a warning rather than failing the audit fix.
 */
function parseOverrideTrialLimit(value, warn = (message) => console.log(`::warning::${message}`)) {
  if (value === undefined || value === "") return DEFAULT_OVERRIDE_TRIAL_LIMIT;
  if (/^\d+$/.test(value)) return Number(value);
  warn(`override-trial-limit must be a non-negative integer, got "${value}"; using ${DEFAULT_OVERRIDE_TRIAL_LIMIT}.`);
  return DEFAULT_OVERRIDE_TRIAL_LIMIT;
}

/**
 * Try candidates one at a time, `maxTrials` per run. A removal
 * is accepted only if every removed entry is neutral, so with the usual one or
 * two neutral entries among many, a batch is rejected almost every time and
 * would burn a 30 s trial for nothing. The window start rotates with the
 * workflow run number, so consecutive runs reach every candidate, and a rerun
 * of the same run number tries and removes the same entries.
 * Each accepted removal must preserve the current complete locked graph.
 * On failure restore the state immediately before the trial, including any
 * earlier accepted removals, without discarding an independent audit fix.
 */
function pruneResolutionNeutralOverrides({
  workspacePath, trackedLockfilePaths, snapshot, restore, regenerate, workflowRunNumber, originalWorkspace, maxTrials = DEFAULT_OVERRIDE_TRIAL_LIMIT, log = console.log,
}) {
  if (maxTrials <= 0) return [];
  const starting = snapshot();
  if (starting.workspace === null) return [];
  // An override written during this run (by `pnpm audit --fix`) is neutral
  // for the lock it was just applied to, so trialing it would drop the pin
  // in the same PR that adds it. The same holds when the fix only raised the
  // replacement of an existing selector. Only entries that were already in
  // the file with the same replacement are candidates.
  const inherited = originalWorkspace === undefined ? null : workspaceRangeCandidates(originalWorkspace).values;
  const current = workspaceRangeCandidates(starting.workspace);
  const keys = current.keys.filter((key) => !inherited || inherited.get(key) === current.values.get(key));
  if (!keys.length) return [];
  const lockfiles = new Set(trackedLockfilePaths);
  const readGraphs = () => trackedLockfilePaths.map((path) => {
    const graph = readLockfileOutsideOverrides(path);
    if (graph === null) return null;
    const raw = readFileSync(path, "utf8");
    const document = skipEnvDocument(raw);
    return [raw.slice(0, raw.length - document.length), graph];
  });
  const baselineGraphs = readGraphs();
  if (baselineGraphs.some((graph) => graph === null)) {
    log("Range override cleanup skipped: could not read every locked dependency graph.");
    return [];
  }
  const expectedGraphs = JSON.stringify(baselineGraphs);
  const ordered = [...keys].sort();
  const run = Number(workflowRunNumber);
  const first = Number.isSafeInteger(run) && run > 0 ? ((run - 1) * maxTrials) % ordered.length : 0;
  const window = Array.from({ length: Math.min(ordered.length, maxTrials) }, (_, i) =>
    ordered[(first + i) % ordered.length]);
  const removed = [];
  let trials = 0;
  for (const key of window) {
    const before = snapshot();
    const candidate = workspaceRangeCandidates(before.workspace, new Set([key]));
    if (candidate.text === before.workspace) continue;
    trials++;
    let accepted = false;
    try {
      writeFileSync(workspacePath, candidate.text);
      regenerate();
      const after = snapshot();
      if (after.workspace !== candidate.text) {
        log(`Range override cleanup: kept ${key}; pnpm rewrote pnpm-workspace.yaml.`);
      } else if (!Object.entries(before.files).every(([path, content]) =>
          path === workspacePath || lockfiles.has(path) || after.files[path] === content)) {
        log(`Range override cleanup: kept ${key}; the trial changed an unrelated file.`);
      } else if (JSON.stringify(readGraphs()) !== expectedGraphs) {
        log(`Range override cleanup: kept ${key}; removing it changes the locked dependency graph.`);
      } else {
        accepted = true;
      }
    } catch (e) {
      // A failed trial is not evidence that removal is safe.
      log(`Range override cleanup: kept ${key}; the pnpm trial failed: ${e.shortMessage ?? e.message}`);
    } finally {
      if (!accepted) restore(before);
    }
    if (accepted) removed.push(key);
  }
  log(`Range override cleanup: ${keys.length} candidates, ${trials} pnpm trials, ${removed.length} removed, ${keys.length - window.length} left unverified this run.`);
  return removed;
}

function main() {
  const cwd = process.cwd();
  const auditLevel = process.env.AUDIT_LEVEL || "moderate";
  const lockfilePath = join(cwd, "pnpm-lock.yaml");
  const workspacePath = join(cwd, "pnpm-workspace.yaml");
  const packageJsonPath = join(cwd, "package.json");
  // Capture every workspace project's expected lockfile path before any
  // pnpm command can create or rewrite one. This fixed list lets rollback
  // restore existing files and delete files created during the run without
  // depending on another discovery command after a failure.
  const trackedLockfilePaths = findPnpmLockfilePaths(cwd);

  const trackedManifestPaths = trackedLockfilePaths.map((path) => join(dirname(path), "package.json"));
  const trackedPaths = [...new Set([...trackedLockfilePaths, ...trackedManifestPaths, workspacePath])].sort();
  let repoRoot = process.env.GITHUB_WORKSPACE;
  if (!repoRoot) {
    try {
      repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      repoRoot = cwd;
    }
  }
  repoRoot = realpathSync(repoRoot);
  const outputPaths = new Map(trackedPaths.map((path) => {
    const local = relative(repoRoot, path);
    const workspaceLocal = relative(cwd, path);
    if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`) ||
        workspaceLocal === ".." || workspaceLocal.startsWith(`..${sep}`) || /[\r\n]/.test(local)) {
      throw new Error(`Workspace file is outside the publication scope: ${path}`);
    }
    return [path, local.split(sep).join("/")];
  }));

  const outputFile = process.env.GITHUB_OUTPUT;
  const setOutput = (name, value) => {
    if (!outputFile) return;
    appendFileSync(outputFile, `${name}=${value}\n`);
  };
  const setMultilineOutput = (name, value) => {
    if (!outputFile) return;
    // A fixed delimiter could theoretically collide with the value itself
    // (advisory titles/URLs come from GitHub's advisory database, outside
    // this action's control) and corrupt $GITHUB_OUTPUT parsing — a random
    // delimiter per call closes that off entirely.
    const delimiter = `LOCKFILE_AUDIT_FIX_EOF_${randomBytes(16).toString("hex")}`;
    appendFileSync(outputFile, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
  };

  // pnpm writes an override it can't express as a lockfile-only version
  // bump to pnpm-workspace.yaml if one exists, or to package.json's
  // `pnpm.overrides` otherwise — and can create pnpm-workspace.yaml from
  // scratch to do it. So all workspace lockfiles plus both configuration
  // files are part of the state a rollback must restore.
  const snapshot = () => {
    const lockfiles = Object.fromEntries(
      trackedLockfilePaths.map((path) => [path, existsSync(path) ? readFileSync(path, "utf8") : null]),
    );
    return {
      lockfiles,
      files: Object.fromEntries(trackedPaths.map((path) => [path, existsSync(path) ? readFileSync(path, "utf8") : null])),
      workspace: existsSync(workspacePath) ? readFileSync(workspacePath, "utf8") : null,
    };
  };
  const restore = (snap) => {
    for (const [path, text] of Object.entries(snap.files)) {
      if (text === null) {
        if (existsSync(path)) unlinkSync(path);
      } else {
        writeFileSync(path, text);
      }
    }
  };

  readFileSync(lockfilePath);
  for (const path of trackedManifestPaths) readFileSync(path);
  const original = snapshot();
  const { report: beforeAudit, hasBlockingAdvisories } = runAuditSafe(auditLevel, cwd);

  runFix("update", cwd);
  let fallback = original;
  try {
    verifyInstallable(cwd);
    fallback = snapshot();
  } catch (e) {
    console.log(
      `::warning::pnpm verification failed after the update-mode fix; reverting workspace lockfiles, pnpm-workspace.yaml, and package manifests to their original state. ${e.message}`,
    );
    restore(original);
  }

  runFix("override", cwd);
  try {
    dedupeWorkspaceOverrides(workspacePath);
    dedupePackageJsonOverrides(packageJsonPath);
    const lockfilePaths = trackedLockfilePaths.filter(existsSync);
    pruneOrphanedWorkspaceOverrides(workspacePath, lockfilePath, lockfilePaths);
    pruneOrphanedPackageJsonOverrides(packageJsonPath, lockfilePath, lockfilePaths);
    annotateMinimumReleaseAgeExclude(workspacePath);
    pruneEmptyWorkspaceScaffold(workspacePath, original.workspace);
    verifyInstallable(cwd);
  } catch (e) {
    // fallback is still `original` here when the update-mode install above
    // also failed — say so, rather than always claiming an update-mode
    // result that may never have existed.
    const revertTarget = fallback === original ? "their original state" : "the update-mode-only result";
    console.log(
      `::warning::Override-mode cleanup or verification failed; reverting workspace lockfiles, pnpm-workspace.yaml, and package manifests to ${revertTarget}. ${e.message}`,
    );
    restore(fallback);
  }

  let maxTrials = parseOverrideTrialLimit(process.env.OVERRIDE_TRIAL_LIMIT);
  if (maxTrials > 0 && hasBlockingAdvisories &&
      Object.entries(snapshot().files).every(([path, content]) => content === original.files[path])) {
    console.log(`Range override cleanup skipped: the audit reported advisories at ${auditLevel} and the fix left the workspace unchanged.`);
    maxTrials = 0;
  }
  const removedRangeOverrides = pruneResolutionNeutralOverrides({
    workspacePath,
    // Some shared-lockfile workspace members have no local lockfile.
    trackedLockfilePaths: trackedLockfilePaths.filter(existsSync),
    snapshot,
    restore,
    workflowRunNumber: process.env.GITHUB_RUN_NUMBER,
    originalWorkspace: original.workspace ?? "",
    maxTrials,
    regenerate: () => execFileSync("pnpm", ["install", "--lockfile-only", "--no-frozen-lockfile", "--ignore-scripts"], {
      cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 1024 * 1024 * 64,
    }),
  });
  const after = snapshot();
  const changed = trackedPaths.some((path) => after.files[path] !== original.files[path]);
  let afterAudit;
  if (changed) {
    try {
      const currentLockfiles = findPnpmLockfilePaths(cwd);
      if (JSON.stringify(currentLockfiles) !== JSON.stringify(trackedLockfilePaths)) {
        throw new Error("Workspace membership changed during audit");
      }
      if (trackedPaths.some((path) => original.files[path] !== null && after.files[path] === null)) {
        throw new Error("Publication requires a deletion; changed-files only supports existing files");
      }
      execFileSync("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], {
        cwd, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1024 * 1024 * 64,
      });
      const verified = snapshot();
      if (trackedPaths.some((path) => verified.files[path] !== after.files[path])) {
        throw new Error("Frozen verification modified publication files");
      }
      afterAudit = JSON.parse(execFileSync("pnpm", ["audit", `--audit-level=${auditLevel}`, "--json"], {
        cwd, encoding: "utf8", maxBuffer: 1024 * 1024 * 64,
      }));
    } catch (e) {
      restore(original);
      throw new Error(`Publication verification failed; restored original workspace files. ${e.message}`, { cause: e });
    }
  }
  setMultilineOutput("changed-files", changed
    ? trackedPaths.filter((path) => after.files[path] !== null).map((path) => outputPaths.get(path)).sort().join("\n")
    : "");
  setOutput("changed", changed);

  if (!changed) {
    console.log("No lockfile changes; nothing to fix.");
    setOutput("runtime-deps-changed", false);
    setMultilineOutput("changed-names", "");
    setMultilineOutput("summary", "");
    return;
  }

  const normalize = loadFixedGroupNormalizer(cwd);
  const changedNames = [
    ...new Set(
      trackedLockfilePaths
        .flatMap((path) =>
          diffRuntimeDeps({
            beforeText: original.lockfiles[path] ?? "",
            afterText: after.lockfiles[path] ?? "",
            cwd: dirname(path),
          }),
        )
        .map(normalize),
    ),
  ].sort();
  setOutput("runtime-deps-changed", changedNames.length > 0);
  setMultilineOutput("changed-names", changedNames.join("\n"));
  console.log(
    changedNames.length > 0
      ? `Runtime dependency changes detected in: ${changedNames.join(", ")}`
      : "No runtime dependency changes (devDependencies-only and/or pnpm-workspace.yaml/package.json-overrides changes).",
  );

  const summary = buildSummary(beforeAudit, afterAudit);
  setMultilineOutput("summary", removedRangeOverrides.length
    ? [summary, "", "Removed range overrides without changing the locked dependency graph:",
        ...removedRangeOverrides.map((key) => "- `" + key + "`")].join("\n")
    : summary);
}

// Only auto-run when executed directly (`node lockfile-audit-fix.mjs`), not
// when imported by the test file.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

export {
  extractAdvisoryIds,
  findFixedAdvisoryIds,
  findAdvisoryById,
  formatAdvisoryLine,
  formatAdvisoryLines,
  parseImporters,
  loadFixedGroupNormalizer,
  diffRuntimeDeps,
  buildSummary,
  parseOverrideSelector,
  parseVersionInterval,
  compareVersions,
  isIntervalSubset,
  dedupeOverrideEntries,
  parseOverrideLine,
  findOverridesBlock,
  dedupeWorkspaceOverrides,
  dedupePackageJsonOverrides,
  overrideTargetName,
  isMentioned,
  readLockfileOutsideOverrides,
  findPnpmLockfilePaths,
  findPnpmLockfiles,
  readAllLockfilesOutsideOverrides,
  pruneOrphanedOverrideEntries,
  workspaceRangeCandidates,
  parseOverrideTrialLimit,
  pruneResolutionNeutralOverrides,
  pruneOrphanedWorkspaceOverrides,
  pruneOrphanedPackageJsonOverrides,
  findTopLevelBlock,
  parseExcludeListItem,
  splitExcludeEntry,
  annotateMinimumReleaseAgeExclude,
  isYamlContentEmpty,
  pruneEmptyWorkspaceScaffold,
  enableMinimumReleaseAgeExcludePrune,
};
