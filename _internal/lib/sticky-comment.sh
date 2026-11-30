#!/usr/bin/env bash
# Usage: sticky-comment.sh
# Posts the pull request comment BODY, which must start with MARKER_PREFIX. By default it posts a new comment and
# then hides the newest 100 earlier bot comments that start with MARKER_PREFIX as outdated; with STICKY=true it
# updates the newest such comment in place instead.
# Environment: GH_TOKEN, GH_ENTERPRISE_TOKEN, MARKER_PREFIX, BODY, PR_NUMBER (empty when not a pull request), STICKY.
# Writes comment-id and existing-body to GITHUB_OUTPUT.
set -eo pipefail

export GH_HOST="${GITHUB_SERVER_URL#*://}"
if [ -z "$PR_NUMBER" ]; then
  echo "::notice::sticky-comment: not a pull_request event — skipping"
  exit 0
fi

if [ "${BODY:0:${#MARKER_PREFIX}}" != "$MARKER_PREFIX" ]; then
  echo "::error::sticky-comment: body must start with marker-prefix"
  exit 1
fi

list_matches() {
  gh api --paginate --slurp \
    "repos/$GITHUB_REPOSITORY/issues/$PR_NUMBER/comments" | \
    jq -c --arg m "$MARKER_PREFIX" \
      '[ .[][] | select(.user.type == "Bot" and (.body | startswith($m))) | {id: .id, node_id: .node_id, body: .body} ]'
}

MATCHES=$(list_matches)
EXISTING_BODY=$(printf '%s' "$MATCHES" | jq -r 'last | .body // empty')

EOF=$(dd if=/dev/urandom bs=15 count=1 status=none | base64)
{
  echo "existing-body<<$EOF"
  echo "$EXISTING_BODY"
  echo "$EOF"
} >> "$GITHUB_OUTPUT"

PAYLOAD=$(jq -n --arg body "$BODY" '{body: $body}')
if [ "$STICKY" = "true" ]; then
  EXISTING_ID=$(printf '%s' "$MATCHES" | jq -r 'last | .id // empty')
  if [ -n "$EXISTING_ID" ]; then
    echo "$PAYLOAD" | gh api "repos/$GITHUB_REPOSITORY/issues/comments/$EXISTING_ID" \
      -X PATCH --input - > /dev/null
    echo "comment-id=$EXISTING_ID" >> "$GITHUB_OUTPUT"
    exit 0
  fi
fi

COMMENT_ID=$(echo "$PAYLOAD" | gh api "repos/$GITHUB_REPOSITORY/issues/$PR_NUMBER/comments" \
  -X POST --input - | jq -r '.id // empty')
if [ -z "$COMMENT_ID" ]; then
  echo "::error::sticky-comment: failed to create comment (no id returned)"
  exit 1
fi
echo "comment-id=$COMMENT_ID" >> "$GITHUB_OUTPUT"

if [ "$STICKY" = "true" ]; then
  exit 0
fi

# Hide only after the new comment exists, so a failed post never leaves the PR
# without a visible comment. Comments newer than ours belong to a concurrent run.
# nodes(ids:) rejects more than 100 ids, so only the newest 100 are looked up: earlier runs normally hid the
# older ones. Not batched, which would query every earlier comment on each run, and not deleted, which would
# lose the history.
if ! OLDER=$(list_matches | jq -c --argjson id "$COMMENT_ID" '[ .[] | select(.id < $id) ] | .[-100:] | map(.node_id)'); then
  echo "::warning::sticky-comment: could not list the earlier comments to hide"
  exit 0
fi
if [ "$(printf '%s' "$OLDER" | jq length)" = "0" ]; then
  exit 0
fi
NODE_IDS=$(printf '%s' "$OLDER" | jq -r 'map("\"" + . + "\"") | join(",")')
if ! VISIBLE=$(gh api graphql -f query="query { nodes(ids: [$NODE_IDS]) { ... on IssueComment { id isMinimized } } }" | \
  jq -r '.data.nodes[] | select(.isMinimized == false) | .id'); then
  echo "::warning::sticky-comment: could not check which earlier comments are hidden"
  exit 0
fi
while read -r NODE_ID; do
  [ -n "$NODE_ID" ] || continue
  if ! gh api graphql \
    -f query='mutation($id: ID!) { minimizeComment(input: {subjectId: $id, classifier: OUTDATED}) { minimizedComment { isMinimized } } }' \
    -f id="$NODE_ID" > /dev/null; then
    echo "::warning::sticky-comment: could not hide the earlier comment $NODE_ID"
  fi
done <<< "$VISIBLE"
