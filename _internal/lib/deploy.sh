#!/usr/bin/env bash
# Usage: deploy.sh
# Runs tailor deploy --json from the current directory and writes its result to GITHUB_OUTPUT as result, then
# resolves the application URL of the workspace and writes it as app-url ("" when it cannot be resolved).
# Environment: TAILOR_RUN (set by sdk-setup.sh), TAILOR_PLATFORM_WORKSPACE_ID.
set -eo pipefail

CODE=0
RESULT=$($TAILOR_RUN tailor deploy --yes --json) || CODE=$?
if [ "$CODE" -ne 0 ]; then
  echo "::error title=tailor deploy::tailor deploy failed with exit code $CODE; the SDK's JSON error is in this step's log"
  exit "$CODE"
fi

# A deploy plugin that writes to stdout puts more than one line into RESULT, which a plain result=... line would turn
# into a malformed output after the deployment has already been applied.
DELIMITER=$(dd if=/dev/urandom bs=15 count=1 status=none | base64)
{
  echo "result<<$DELIMITER"
  printf '%s\n' "$RESULT"
  echo "$DELIMITER"
} >> "$GITHUB_OUTPUT"

if APP_JSON=$($TAILOR_RUN tailor show --json 2>/dev/null); then
  APP_URL=$(echo "$APP_JSON" | jq -r '.url // ""')
else
  APP_URL=""
fi
echo "app-url=$APP_URL" >> "$GITHUB_OUTPUT"
