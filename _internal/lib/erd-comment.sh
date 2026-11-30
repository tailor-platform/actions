#!/usr/bin/env bash
# Usage: erd-comment.sh
# Posts the ERD preview comment: a list of viewer links, or a note that no ERD changes are relevant when LINKS is [].
# Environment: LINKS (JSON array of {label, url}), BASE_REF (may be empty), SERVER_URL, and what sticky-comment.sh reads
# (GH_TOKEN, GH_ENTERPRISE_TOKEN, PR_NUMBER, STICKY).
set -eo pipefail

MARKER="<!-- tailor-erd-preview -->"

if ! printf '%s' "$LINKS" | jq -e 'type == "array"' >/dev/null; then
  echo "::error::links must be a JSON array"
  exit 1
fi

if ! printf '%s' "$LINKS" | jq -e \
  '[.[] | (type == "object") and ((.label | type) == "string") and ((.label | length) > 0) and ((.url | type) == "string") and ((.url | length) > 0)] | all' \
  >/dev/null; then
  echo "::error::each links entry must be an object with non-empty string label and url fields"
  exit 1
fi

LINKS_COUNT=$(printf '%s' "$LINKS" | jq 'length')
if [ "$LINKS_COUNT" -eq 0 ]; then
  BODY="${MARKER}"$'\n'"## 🗺️ ERD preview"$'\n\n'"No relevant ERD changes in this update."
else
  DIFF_NOTE=""
  [ -n "$BASE_REF" ] && DIFF_NOTE=" Each viewer can switch between the current schema and a diff against base branch \`$BASE_REF\`."
  GHES=$(bash "$(dirname "${BASH_SOURCE[0]}")/is-ghes.sh" "$SERVER_URL")
  if [ "$GHES" = "false" ]; then
    LIST=$(printf '%s' "$LINKS" | jq -r '.[] | "- **\(.label)**: [view](\(.url))"')
    DESCRIPTION="Self-contained ERD viewer HTML built for this run."
  else
    LIST=$(printf '%s' "$LINKS" | jq -r '.[] | "- **\(.label)**: [run](\(.url))"')
    DESCRIPTION="These are candidate ERD viewer artifact names; irrelevant namespaces produce no artifact. After the run completes, download the ZIP from the run page, extract it, and open the HTML locally."
  fi
  BODY="${MARKER}"$'\n'"## 🗺️ ERD preview"$'\n\n'"${DESCRIPTION}${DIFF_NOTE}"$'\n'"${LIST}"
fi

MARKER_PREFIX="$MARKER" BODY="$BODY" bash "$(dirname "${BASH_SOURCE[0]}")/sticky-comment.sh"
