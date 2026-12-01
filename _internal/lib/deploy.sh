#!/usr/bin/env bash
# Usage: deploy.sh
# Runs tailor deploy from the current directory, then resolves the application URL of the workspace and writes it to
# GITHUB_OUTPUT as app-url ("" when it cannot be resolved).
# Environment: TAILOR_RUN (set by sdk-setup.sh), TAILOR_PLATFORM_WORKSPACE_ID.
set -eo pipefail

$TAILOR_RUN tailor deploy --yes

if APP_JSON=$($TAILOR_RUN tailor show --json 2>/dev/null); then
  APP_URL=$(echo "$APP_JSON" | jq -r '.url // ""')
else
  APP_URL=""
fi
echo "app-url=$APP_URL" >> "$GITHUB_OUTPUT"
