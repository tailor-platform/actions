import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

const [stdoutPath, stderrPath, exitCode, githubOutput] = process.argv.slice(2);
const stdout = readFileSync(stdoutPath, "utf8");
const stderr = readFileSync(stderrPath, "utf8");
const actions = { create: "+", update: "~", delete: "-", replace: "±" };
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const rows = (value) => Array.isArray(value) ? value : [];
const safeText = (value) => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, " ") : "";

function parsePlan(line) {
  try {
    const value = JSON.parse(line);
    if (value && Array.isArray(value.changes) && value.changes.every((entry) =>
        entry && Object.hasOwn(actions, entry.action) && typeof entry.name === "string")) {
      // Payloads without a summary (or with a partial one) still list every change, so count from the list.
      const summary = Object.fromEntries(Object.keys(actions).map((key) => [key,
        count(value.summary?.[key]) ? value.summary[key] : value.changes.filter((entry) => entry.action === key).length]));
      return { ...value, summary: { ...value.summary, ...summary } };
    }
  } catch {
    // Package managers and plugins can print other lines to stdout.
  }
  return undefined;
}

function nameOf(entry) {
  return [entry.namespace, entry.name].map(safeText).filter(Boolean).join("/");
}

function labelOf(entry) {
  const labels = rows(entry.labels).map(safeText).filter(Boolean);
  return labels.length ? ` (${labels.join(", ")})` : "";
}

function detailsOf(entries, describe) {
  return rows(entries).filter((entry) => entry && typeof entry === "object").map(describe);
}

function render(plan) {
  const { summary, changes } = plan;
  const lines = changes.map((entry) => {
    const forced = entry.forcedBySdkVersion ? " [forced by SDK version]" : "";
    return `${actions[entry.action]} ${nameOf(entry)}${labelOf(entry)}${forced}`;
  });
  const appendSection = (title, items) => {
    if (items.length) lines.push("", `${title}:`, ...items.map((item) => `  ${item}`));
  };
  appendSection("Warnings", detailsOf(plan.warnings, (warning) =>
    [safeText(warning.type), safeText(warning.resourceType), nameOf(warning),
      safeText(warning.managedBy), safeText(warning.appId), safeText(warning.reason)].filter(Boolean).join(" "),
  ));
  appendSection("Owner conflicts (will require confirmation on apply)", detailsOf(plan.conflicts, (entry) =>
    `${safeText(entry.resourceType)} ${nameOf(entry)} — owned by ${safeText(entry.currentOwner)}`,
  ));
  appendSection("Takeovers (will require confirmation on apply)", detailsOf(plan.takeovers, (entry) =>
    [safeText(entry.action), safeText(entry.resourceType), nameOf(entry), safeText(entry.currentOwner)].filter(Boolean).join(" "),
  ));
  appendSection("Notes", detailsOf(plan.notes, (entry) =>
    `${nameOf(entry)} — ${safeText(entry.message)}`,
  ));
  appendSection("Hooks to run after apply", detailsOf(plan.pendingDeployedHooks, (entry) =>
    [safeText(entry.application), safeText(entry.pluginId)].filter(Boolean).join(" / "),
  ));
  const updates = count(summary.forcedBySdkVersion) && summary.forcedBySdkVersion > 0
    ? ` (${summary.forcedBySdkVersion} forced by SDK version)` : "";
  const replacements = summary.replace ? `, ${summary.replace} to replace` : "";
  const labels = count(summary.labelRefreshes) && summary.labelRefreshes > 0
    ? `, ${summary.labelRefreshes} to refresh labels` : "";
  if (lines.length) lines.push("");
  lines.push(`Plan: ${summary.create} to create, ${summary.update} to update${updates}, ${summary.delete} to delete${replacements}${labels}`);
  return lines.join("\n");
}

const multiline = (value) => typeof value === "string" ? value.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, " ") : "";

// `--json` makes the CLI report a failure as one JSON line on stderr and skip the `::error` annotation it prints
// otherwise, so rebuild both from the envelope instead of rerunning the dry run without `--json`.
function readCliError(line) {
  try {
    const { error } = JSON.parse(line);
    if (error && typeof error.code === "string" && typeof error.message === "string") {
      const detail = (label, value) => typeof value === "string" && value ? [`  ${label}: ${multiline(value)}`] : [];
      return [`Error [${safeText(error.code)}]: ${multiline(error.message)}`,
        ...detail("Details", error.details), ...detail("Suggestion", error.suggestion)].join("\n");
    }
  } catch {
    // Not JSON: leave the line as it is.
  }
  return undefined;
}

function renderFailure(stderr) {
  const annotations = [];
  const text = stderr.split(/\r?\n/).map((line) => {
    const message = readCliError(line);
    if (!message) return line;
    const code = message.match(/^Error \[(.*?)\]: /)[1];
    const escaped = message.replaceAll("%", "%25").replaceAll("\n", "%0A");
    annotations.push(`::error title=${code.replace(/[%:,]/g, "")}::${escaped}`);
    return message;
  }).join("\n");
  return { text, annotations };
}

function inlineCode(value) {
  return `\`${value.replaceAll("`", "’")}\``;
}

function renderWarning(plan) {
  const sections = [["delete", "Deletes"], ["replace", "Replaces"]].flatMap(([action, verb]) => {
    const total = plan.summary[action];
    if (!total) return [];
    const entries = plan.changes.filter((entry) => entry.action === action);
    const lines = [`**${verb} ${total} resource${total === 1 ? "" : "s"}**`];
    if (entries.length === total) {
      for (const entry of entries.slice(0, 50)) {
        lines.push(`- ${inlineCode(nameOf(entry).slice(0, 200))}${labelOf(entry).slice(0, 160)}`);
      }
      if (total > 50) lines.push(`- …and ${total - 50} more in the plan output`);
    } else {
      lines.push("Could not list all names. See the plan output.");
    }
    return [lines.join("\n")];
  });
  return sections.length ? quoteWarning(sections.join("\n\n")) : "";
}

function quoteWarning(message) {
  return ["> [!WARNING]", ...message.split("\n").map((line) => line ? `> ${line}` : ">")].join("\n");
}

let plan;
const chatter = [];
for (const line of stdout.split(/\r?\n/)) {
  const record = parsePlan(line);
  if (record) plan = record;
  else chatter.push(line);
}
const missingPlan = "Could not read the JSON plan. See the job log for diagnostics.";
const planOutput = plan ? render(plan) : exitCode === "0" ? missingPlan : "";
const failure = exitCode === "0" ? { text: stderr, annotations: [] } : renderFailure(stderr);
const output = [chatter.join("\n").trimEnd(), planOutput, failure.text.trimEnd()].filter(Boolean).join("\n");
const warning = exitCode !== "0" ? "" : plan ? renderWarning(plan) : quoteWarning(missingPlan);

console.log([output, ...failure.annotations].join("\n"));
const delimiter = randomUUID();
appendFileSync(githubOutput,
  `exit-code=${exitCode}\noutput<<${delimiter}\n${output}\n${delimiter}\nwarning<<${delimiter}\n${warning}\n${delimiter}\n`,
);
