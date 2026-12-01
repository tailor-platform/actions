#!/usr/bin/env bash
# Usage: sdk-setup.sh
# Masks the machine user credentials, resolves the tailor runner from PACKAGE_MANAGER (empty means npx) and writes it
# to GITHUB_ENV as TAILOR_RUN, then logs in to Tailor Platform from the current directory.
# Environment: PLATFORM_CLIENT_ID, PLATFORM_CLIENT_SECRET, PACKAGE_MANAGER (pnpm, npm, yarn, or bun).
set -eo pipefail

echo "::add-mask::$PLATFORM_CLIENT_ID"
echo "::add-mask::$PLATFORM_CLIENT_SECRET"

# RUN is one of a fixed set of literals chosen by the case below (never user input), so writing it to
# GITHUB_ENV cannot inject code.
case "$PACKAGE_MANAGER" in
  pnpm) RUN="pnpm exec" ;;
  yarn) RUN="yarn" ;;
  bun)  RUN="bunx" ;;
  npm|"") RUN="npx" ;;
  *)
    echo "::error::Unsupported package-manager '$PACKAGE_MANAGER' (expected pnpm, npm, yarn, or bun)"
    exit 1
    ;;
esac
echo "TAILOR_RUN=$RUN" >> "$GITHUB_ENV"

TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID="$PLATFORM_CLIENT_ID" \
  TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET="$PLATFORM_CLIENT_SECRET" \
  $RUN tailor login --machine-user
