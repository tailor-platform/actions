#!/usr/bin/env bash
# Usage: destructive-changes.sh
# Prints a Markdown warning that lists the resources a plan deletes or replaces (their counts when the names cannot
# be read), or nothing when it has none.
# Only when the summary lines of the text plan do not rule them out does it run tailor deploy --dry-run --json
# from the current directory, because the text plan has no reliable form to read names from.
# Environment: DRY_RUN_OUTPUT (the text plan), TAILOR_RUN (set by sdk-setup.sh), TAILOR_PLATFORM_WORKSPACE_ID.
set -eo pipefail

SUMMARIES=$(printf '%s\n' "$DRY_RUN_OUTPUT" | grep -E '^Plan: .*, [0-9]+ to delete' || true)
count() {
  printf '%s\n' "$SUMMARIES" | { grep -oE "[0-9]+ to $1" || true; } | awk '{ total += $1 } END { print total + 0 }'
}
DELETES=$(count delete)
REPLACES=$(count replace)
if [ -n "$SUMMARIES" ] && [ "$DELETES" = 0 ] && [ "$REPLACES" = 0 ]; then
  exit 0
fi

JQ_DEFS='
  def heading($verb; $count): "**\($verb) \($count) resource\(if $count == 1 then "" else "s" end)**";
  def entry:
    "- `" + ([.namespace, .name] | map(values) | join("/")) + "`"
    + (.labels | if length > 0 then " (" + join(", ") + ")" else "" end);
  def section($verb):
    select(length > 0)
    | [heading($verb; length)] + map(entry)[:50]
      + (if length > 50 then ["- …and \(length - 50) more in the plan output"] else [] end);
  def alert: "[!WARNING]\n" + join("\n\n") | split("\n") | map("> " + . | rtrimstr(" ")) | join("\n");
'
# Lines that are not the plan come from package managers (Yarn 1) and from plugins that write to stdout.
# The JSON dry-run reads the workspace again. When counts differ, fall back to the text shown in the comment.
if PLAN=$($TAILOR_RUN tailor deploy --dry-run --yes --json) && WARNING=$(printf '%s\n' "$PLAN" | jq -Rnr \
    --arg has_summaries "${SUMMARIES:+yes}" --argjson deletes "$DELETES" --argjson replaces "$REPLACES" "$JQ_DEFS"'
    [inputs | fromjson? | select(type == "object" and (.changes | type) == "array")]
    | last // error("no plan") | .changes
    | if $has_summaries == "yes" and (
        (map(select(.action == "delete")) | length) != $deletes or
        (map(select(.action == "replace")) | length) != $replaces
      ) then [] else . end
    | [
        (map(select(.action == "delete")) | section("Deletes")),
        (map(select(.action == "replace")) | section("Replaces"))
      ]
    | map(join("\n")) | select(length > 0) | alert
  ') && { [ -n "$WARNING" ] || [ -z "$SUMMARIES" ]; }; then
  printf '%s' "$WARNING"
  exit 0
fi

jq -nr --argjson deletes "$DELETES" --argjson replaces "$REPLACES" --arg summaries "$SUMMARIES" "$JQ_DEFS"'
  if $summaries == "" then
    ["Could not determine whether this plan deletes or replaces resources. See the plan output."]
  else
    [
      ($deletes | select(. > 0) | heading("Deletes"; .)),
      ($replaces | select(. > 0) | heading("Replaces"; .)),
      "Could not list their names. See the plan output."
    ]
  end | alert
'
