#!/usr/bin/env bash
# Usage: . pr-artifact.sh; put_pr_artifact <name> <file> <commit sha>
# Publishes the Markdown <file> as the artifact <name> of pull request PR_NUMBER, for <commit sha>, and sets
# PR_ARTIFACT_URL to its page. A name holding characters an artifact name cannot gets them replaced and a checksum of
# the original name appended, so two names never share an artifact. When it cannot publish, including on GitHub
# Enterprise Server, which has no pull request artifacts, it prints a warning and returns 1.
# Environment: GH_TOKEN, GH_ENTERPRISE_TOKEN, GITHUB_SERVER_URL, GITHUB_REPOSITORY, PR_NUMBER.

export GH_HOST="${GITHUB_SERVER_URL#*://}"

put_pr_artifact() {
  local name path payload errors response number reason status=0
  PR_ARTIFACT_URL=""
  # The API takes at most 231 characters: letters and digits, each followed by combining marks, joined by " ._-".
  name=$(jq -rn --arg name "$1" --arg sum "$(printf '%s' "$1" | cksum | cut -d' ' -f1)" '
    def clean: gsub("[^\\p{L}\\p{N}\\p{M} ._-]+"; "-") | gsub("(?<![\\p{L}\\p{N}\\p{M}])\\p{M}+"; "")
      | sub("^[^\\p{L}\\p{N}]+"; "") | sub("[^\\p{L}\\p{N}\\p{M}]+$"; "");
    if ($name | clean) == $name and ($name | length) <= 231 then $name
    else [($name | clean | .[0:220] | clean), $sum] | map(select(. != "")) | join(" ") end')
  if [ "$(bash "$(dirname "${BASH_SOURCE[0]}")/is-ghes.sh" "$GITHUB_SERVER_URL")" = true ]; then
    echo "::warning::$name was not published: GitHub Enterprise Server has no pull request artifacts. Set pr-artifact to false to stop trying; the comment is posted without the link."
    return 1
  fi
  path="repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER/artifacts/$(jq -rn --arg name "$name" '$name | @uri')"
  payload=$(mktemp "${RUNNER_TEMP:-/tmp}/tailor-pr-artifact.XXXXXX")
  errors=$(mktemp "${RUNNER_TEMP:-/tmp}/tailor-pr-artifact.XXXXXX")
  jq -n --arg sha "$3" --rawfile body "$2" '{type: "generic", commit_oid: $sha, body: $body}' > "$payload"
  local timeout=()
  if command -v timeout > /dev/null; then timeout=(timeout 60); fi
  response=$("${timeout[@]}" gh api --method PUT -H "X-GitHub-Api-Version: 2026-03-10" "$path" --input "$payload" 2> "$errors") || status=$?
  number=$(printf '%s' "$response" | jq -r '.number // empty' 2> /dev/null || true)
  if [ "$status" -ne 0 ] || ! [[ "$number" =~ ^[0-9]+$ ]]; then
    if [ "$status" -eq 124 ]; then
      reason="no answer within 60 seconds"
    else
      reason=$({ cat "$errors"; printf '%s' "$response"; } | tr '\n' ' ' | sed 's/%/%25/g' | cut -c1-500)
    fi
    echo "::warning::Could not publish $name to the pull request's Artifacts tab, so the comment is posted without the link: $reason"
    rm -f "$payload" "$errors"
    return 1
  fi
  rm -f "$payload" "$errors"
  PR_ARTIFACT_URL="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/pull/$PR_NUMBER/artifacts/$number"
}
