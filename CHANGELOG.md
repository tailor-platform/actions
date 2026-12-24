# tailor-platform-actions

## 2.13.0

### Minor Changes

- 5e75de6: `plan` and `preview-comment` take `pr-artifact: true` to also publish their details to the pull request's Artifacts tab and link them from the comment; `preview-comment` does so only when `status` is `success`. `preview-comment`'s new `deploy-result` input adds the changes the deploy applied. The plan comment's warnings now include their messages.

## 2.12.0

### Minor Changes

- 74512a8: Add automatic rotating one-by-one trial pruning of range pnpm workspace overrides (including the one-sided ranges `pnpm audit --fix` writes) that leave the locked dependency graph unchanged.
  
  Skip these trials when the initial audit reports blocking advisories and the fix leaves the workspace unchanged.

## 2.11.1

### Patch Changes

- 1985252: Run the SDK's JSON dry-run only once. The `plan` action renders the PR comment, job summary, and destructive-change warning from the same report, so a change to the workspace between reads can no longer make the warning disagree with the details. The dry-run exit status and CLI diagnostics are preserved. The folded plan output, job log, and step summary are now rendered from that report as a flat resource list, so they no longer show the SDK text output's per-type headings or text-only sub-diffs such as application HTTP adapter changes. When the dry-run fails, the CLI's one-line JSON error is shown as `Error [CODE]: message` with its details and suggestion, and the `::error` annotation is emitted again.

## 2.11.0

### Minor Changes

- ab83643: `deploy` and `preview-deploy` now publish a `result` output: the JSON that `tailor deploy --json` prints, with fields such as the OAuth2 client IDs of each application, the summary and status of the deployment and its warnings. The structure of the JSON depends on the SDK version, so read only the fields that you need and allow for them to be missing. To capture the JSON, the actions now run `tailor deploy --yes --json`: the SDK already wrote the plan and its summary to stderr, so they still appear in the step log, and `--json` only leaves out the "Successfully applied changes." line and the upload progress of static websites. When the deployment fails, the run is annotated with the exit code, because `--json` suppresses the annotation that the SDK adds on its own. The `app-url` and `frontend-urls` outputs are unchanged.
- 3ed9cd4: `plan` now warns in its PR comment, outside the folded plan output, when the plan deletes or replaces resources. The warning lists deletions and replacements separately, with their counts and up to 50 resource names each. When the names cannot be read, it shows the counts alone, and when the plan's summary line cannot be read either, it says that it could not tell. The job's result does not change. To read the names, `plan` runs `tailor deploy --dry-run --json` after a successful dry-run, only when a PR comment is posted and the dry-run's summary line does not rule out deletions and replacements.

## 2.10.1

### Patch Changes

- 78f8690: `plan`, `preview-comment`, `preview-cleanup` and `erd-schema-comment` now read the PR comment logic from the same checkout as the action instead of a separately pinned internal action. Their inputs, outputs and behavior are unchanged. A fix to the comment step now reaches them in the same release, without a second pull request to raise the internal pins.
- bc4f4fa: `deploy`, `plan`, `preview-cleanup` and `preview-deploy` now read the SDK setup, and `deploy` and `preview-deploy` the deploy step, from the same checkout as the action instead of a separately pinned internal action. Their inputs and outputs are unchanged. A fix to either step now reaches them in the same release, without a second pull request to raise the internal pins.

## 2.10.0

### Minor Changes

- 7025639: Add `env-check`, which reports the GitHub variables and secrets a job reads that have no value, names every empty required one in a single annotation, and points to `tailor setup ci env` to register them. It takes only whether each value is set, so the step never sees a secret. The `plan` summary for an empty `workspace-id` now says to create the workspace with `tailor workspace create` and set `TAILOR_PLATFORM_WORKSPACE_ID`, instead of telling you to run deploy first, which fails on an empty workspace ID.
- 1a25409: `plan`, `preview-comment`, `preview-cleanup` and `erd-schema-comment` no longer rewrite their previous PR comment. Each run now hides the earlier comments with the same marker as outdated and posts a new comment. A new `sticky` input, `false` by default, restores the old behavior when set to `true`: the newest matching comment is updated in place.

### Patch Changes

- d902bc1: `lockfile-audit-fix`: support pnpm's experimental lockfile format v13 (`lockfile.format: v13` in `pnpm-workspace.yaml`). With a v13 `pnpm-lock.yaml`, `runtime-deps-changed` and `changed-names` always reported no runtime dependency change, and unused overrides were never pruned from `pnpm-workspace.yaml`. Both now work as they do with the default format. When the format differs between the lockfile before and after the fix, every non-private project that has runtime dependencies is reported as changed. A lockfile that follows the env document pnpm writes when `packageManager` or `configDependencies` is set is now read in both formats; before, `runtime-deps-changed` and override pruning ignored it.
- 8ad97f2: `preview-deploy` and `preview-cleanup` now read the workspace ID from the newest PR comment that carries the preview marker instead of the first one. Once earlier comments are left behind, a workspace that was swept and recreated is found again instead of being created on every push.
- 23be9db: Run yarn through Corepack in `setup`, so `package-manager: yarn` uses the Yarn version that `packageManager` or `devEngines.packageManager` declares. Projects on Yarn 2 or later without a committed `yarnPath` no longer fail in `setup` and `install` with `However the current global version of Yarn is 1.22.22`, and the action no longer needs Yarn or Corepack preinstalled on the runner. With yarn, the runner now needs access to the npm registry and to `repo.yarnpkg.com` (Yarn 2 and later) or `registry.yarnpkg.com` (Yarn 1).

## 2.9.0

### Minor Changes

- cddaf70: Expose all workspace application base URLs from deploy and preview-deploy through app-urls. If the lookup fails, emit a warning and return {} without failing the deployment.
  
  Add an app-urls input to preview-comment. When non-empty, it replaces the App URL row with one named row per application, such as App URL (core). Workflows that pass only app-url need no change.
  
  Add console-urls to deploy and preview-deploy, building Console links from the same application list without another API lookup. Pass them to preview-comment through its new console-urls input to add a Console URL (name) row per application. Console URL generation failures emit a warning and return {} without failing the deployment.
- fa527f1: Persist the SDK bundle cache (`.tailor/cache`) across runs with `actions/cache`, so `tailor deploy` rebuilds only the bundles whose sources changed instead of every bundle on every run. `deploy`, `plan`, and `preview-deploy` restore the cache before bundling. `deploy` and `plan` save it right after bundling, even when the deployment fails, on `push`, `workflow_dispatch`, and `schedule` runs of a branch, and only when the bundles changed; pull request runs restore the cache their base branch saved.
  
  This is on by default. Each saved entry counts toward the repository's Actions cache limit. On GitHub Enterprise Server, `actions/cache` must be available on the server like the other github.com actions. Set the new `bundle-cache` input to `false` to turn it off.

### Patch Changes

- ebabc9c: Print the dry-run output to the job log in `plan`. The output went to the step summary and, on pull requests, the PR comment, so the log of a failed plan showed nothing but `Plan dry-run failed with exit code 1`. The log now shows the CLI's error, for example `Error [WORKSPACE_NOT_FOUND]: Workspace "<id>" was not found.`, and with SDK 2.16.0 or later the run also gets the CLI's error annotation next to the `Plan dry-run failed` one.

## 2.8.0

### Minor Changes

- 980b147: Show when a preview workspace expires in the PR comment. `preview-comment` reads the expiry of the workspace with `tailor workspace get --json` (CLI 2.16.0 or later), using the `tailor` runner and login that `preview-deploy` set up earlier in the same job, and adds an `Expires` row to the comment. A `timezones` input (comma- or newline-separated IANA names, default `UTC`) picks the timezones it is shown in, one under the other, for example `UTC,Asia/Tokyo` shows `2026-10-27 12:00 UTC` and, on the next line, `2026-10-27 21:00 Asia/Tokyo`. A `working-directory` input sets where the CLI is run from in a monorepo. No row is shown for a workspace with no expiry, one that was cleaned up, or when the CLI cannot be run, so existing workflows need no change and get the row once they set `ttl` on `preview-deploy`.

## 2.7.0

### Minor Changes

- f336b14: Use the workflow's GitHub host for API calls in `relevance`, `find-base-run`, `plan`, `preview-deploy`, `preview-comment`, and `preview-cleanup`, including nested comment actions. Support ERD schema export and preview on GitHub Enterprise Server with upload-artifact v3.2.2 ZIP artifacts. On GHES, pass the new `preview-artifact-names` JSON array to `erd-schema-comment` to list candidate artifact names with run-page links; GitHub.com and Enterprise Cloud retain direct HTML links.

## 2.6.0

### Minor Changes

- 02a0e1b: Deprecate the `app-url` and `frontend-urls` outputs of `deploy` and `preview-deploy`. They keep their current values and will be removed in the next major version.
- f42007b: Add `ttl` to preview-deploy and `prune-expired` (with `organization-id` and `folder-id`) to preview-cleanup. With `ttl`, a preview workspace records an expiry that every push to the PR restarts, and with `prune-expired: "true"` every PR close also deletes this app's other `{prefix}-pr-{number}` workspaces in the same folder or organization root whose expiry has passed, so a preview whose own cleanup never ran no longer lingers. A PR that sat idle past `ttl` gets a fresh workspace on its next push, and closing it after its workspace was pruned no longer fails. Both inputs are off by default and existing workflows behave as before.

### Patch Changes

- 108ca2d: Fix preview-deploy and preview-cleanup not finding the workspace ID recorded in the PR comment when jq rejects the `(?P<id>…)` named-group syntax, as the jq 1.7.1 and 1.8.2 release binaries do. `try` hid the error, so an existing preview workspace went unrecognized: a later push tried to create it again and closing the PR skipped deleting it. The group is now written `(?<id>…)`, which those jq versions accept.

## 2.5.1

### Patch Changes

- d5a30a6: Keep workspace package manifests and lockfiles together when auditing dependencies. Snapshot and restore child manifests, verify frozen installation before returning a bounded repo-relative changed-files output, and use that output in the automated PR workflow.
- 9bd658d: Preserve base advisory comparison for normal PR checks. When the base lockfile cannot be audited, restore HEAD and require a clean full audit at the configured severity. Before publishing an audit fix, require both frozen installation and a successful final full audit; roll back all workspace files and emit no outputs if verification fails.
  
  Treat a failed `pnpm audit` that prints an error report (for example a registry outage) as a failed audit instead of an audit with no advisories, so the broken-base fallback and the HEAD audit no longer pass silently.

## 2.5.0

### Minor Changes

- 7b2171f: Expose `frontend-urls` from deploy and preview-deploy as a JSON object mapping all static website names in the deployed workspace to URLs. Resolve URLs with `tailor staticwebsite list --json` after deployment, returning `{}` when no sites exist and supporting SDK versions without deploy hook outputs. Preserve existing workspace and backend URL outputs.

## 2.4.0

### Minor Changes

- d762f26: `relevance` accepts `path-patterns`: newline-separated globs with `*`, `**`, and leading `!` exclusions, checked in order so the last line matching a changed file decides it. Other glob characters (`?+[]{}()\`) are rejected, since tools disagree on their meaning. A workflow can use this instead of `on.<event>.paths`, so its checks always report a status and can be required — a workflow skipped by `on.paths` leaves its required checks pending, while a job skipped by `if` reports success. `relevant-paths` is unchanged, and the diff is relevant when a changed file matches either input.
- 104b5ad: `plan` and `tag-guard` no longer need the checkout to persist its credentials. `plan` authenticates its base-branch fetch with `github-token`, and `tag-guard` takes a new optional `github-token` input for its target-branch fetch; the token is passed to that one `git fetch` and is never written to `.git/config`, so callers can check out with `persist-credentials: false`. Without a token, both fetch as before, relying on the credentials the checkout persisted.

### Patch Changes

- 0495746: `check-licenses` now runs `pnpm licenses list -r` when the working directory is inside a pnpm workspace (a `pnpm-workspace.yaml` in it or any parent directory, whatever the file contains). Starting with pnpm 12.8.0, `pnpm licenses list` without `-r` only reports the current project's own dependencies, so at a workspace root whose `package.json` has no dependencies it returned `{}` and the action passed without checking any of the sub-projects' licenses. With `-r`, every pnpm version checks the whole workspace again, matching how earlier pnpm versions (checked on 10.33.0 and 12.4.1) behaved without it. Projects with no `pnpm-workspace.yaml` above them keep running without `-r`, since pnpm 10 crashes on `licenses list -r` in such a project when it has a `file:` dependency on its own subdirectory.
- 4f17cc0: `drift-check` now points the job summary at `tailor setup update` when the installed `@tailor-platform/sdk-plugin-setup` provides it, so a drifted repository can regenerate every workflow recorded in `.github/tailor.lock` with one command instead of re-running `tailor setup ci <kind>` with the original flags for each target. Plugins without `setup update` keep the previous "Re-run `tailor setup` to regenerate" hint.

## 2.3.5

### Patch Changes

- 1542fb8: `lockfile-audit-fix` now enables `minimumReleaseAgeExcludePrune` via a `pnpm-workspace.yaml` setting instead of the `--config.minimum-release-age-exclude-prune=true` CLI flag before running `pnpm install`/`pnpm dedupe`. pnpm's Rust v12 CLI deliberately left this key off the allowlist of `--config.<key>` tokens it re-applies after the yaml/env config layers load (pnpm/pnpm#13930), and the equivalent `PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE_PRUNE` env var is dropped the same way, so the CLI flag silently stopped pruning stale `minimumReleaseAgeExclude` entries under pnpm 12 while still working under pnpm 11. The setting is only injected when the workspace file doesn't already declare it (an explicit `minimumReleaseAgeExcludePrune: false` is left alone) and is stripped back out once install/dedupe finish, so it never appears as an unrequested addition to the caller's own `pnpm-workspace.yaml`.

## 2.3.4

### Patch Changes

- aff56d3: `drift-check` now probes `tailor setup check --help` to decide whether to pass `--ci`, instead of always passing it. Newer `@tailor-platform/sdk-plugin-setup` versions detect CI on their own and reject an explicit `--ci` as an unknown flag, which was failing the `tailor-drift-check` step outright (misreported as an unexpected auth/network/config error). Older versions still require `--ci` to skip a local-only check, so it is only dropped once the installed SDK's own `--help` output confirms it no longer accepts the flag.

## 2.3.3

### Patch Changes

- 09031ab: `lockfile-audit-fix` now also drops `pnpm.overrides`/`pnpm-workspace.yaml overrides:` entries whose target package no longer appears anywhere in the dependency tree. In workspaces configured with `sharedWorkspaceLockfile: false`, every project lockfile is checked before an override is considered orphaned, and changes to those lockfiles participate in rollback and the action's change outputs. Nothing else ever removes an override once its purpose is gone (e.g. a package that leaves the tree once its own dependent is upgraded away), so without this the list only grew over time, and Renovate kept filing no-op bump PRs against a pin that protected nothing. Removal overrides whose value is `-` are preserved because their target's absence is intentional. To pin a package ahead of it actually landing in the tree, add a `# keep-override: <reason>` comment directly above the entry in `pnpm-workspace.yaml` to opt it out of pruning (no equivalent exists for `package.json`'s `pnpm.overrides`, since JSON has no comments).
  
  It also inserts a `# Renovate security update: <entry>` comment directly above every version-pinned `pnpm-workspace.yaml` `minimumReleaseAgeExclude` entry that doesn't already have one. `pnpm audit --fix`/`pnpm install` write these `minimumReleaseAge`-bypass entries with no comment at all, but some callers run a separate, always-on policy check requiring this marker on every version-pinned entry as a sign that the bypass was added through this automated flow rather than by hand.

## 2.3.2

### Patch Changes

- 5b24e22: `lockfile-audit-fix` now collapses redundant `pnpm.overrides` entries after `pnpm audit --fix override` runs. Repeated scheduled runs previously left multiple selectors for the same package (e.g. `brace-expansion@<1.1.16`, `brace-expansion@<1.1.17`, `brace-expansion@<1.1.18`) piling up in `pnpm-workspace.yaml`/`package.json` as GHSA advisory ranges and patched versions got revised over time. An entry is now dropped only when another surviving entry for the same package covers a superset version range and pins to the same or a newer version, so no fix coverage is lost.

## 2.3.1

### Patch Changes

- 8b996c2: `lockfile-audit-fix` now passes `--config.minimum-release-age-exclude-prune=true` to its verification `pnpm install`, so pnpm itself drops any `minimumReleaseAgeExclude` entry in `pnpm-workspace.yaml` the freshly-resolved lockfile no longer needs (e.g. a version an earlier fix bypassed the gate for, that a later fix's re-resolution moved away from). Requires pnpm >=11.22.0; a no-op on older pnpm, not an error.

## 2.3.0

### Minor Changes

- 1d4ecc5: `lint-github-actions` now accepts a `paths` input (a space- or
  newline-separated list, forwarded to zizmor), so callers can scope the
  audit to just the workflow/action files changed in a PR instead of always
  auditing the whole repository.

## 2.2.0

### Minor Changes

- c0c7b71: Separate `drift-check` drift findings from execution failures.

  **Behavior change for existing consumers.** Previously, when `tailor setup check --ci` failed for a non-drift reason — expired credentials, a network error, an unloadable config — the action emitted a `::warning::` and the job still passed. It now emits an `::error::` and exits with the check's own status, so these failures surface instead of being reported as a clean canary. Jobs that silently tolerated a broken check will start failing without any workflow change.

  Drift findings themselves stay advisory: they emit `::warning::` annotations and write a step summary without failing the job. Set the new `fail-on-drift` input to `true` to fail on unsuppressed findings.

## 2.1.0

### Minor Changes

- 82a4b37: Add `lockfile-audit`, `lockfile-audit-fix`, `create-signed-pr`, and `lint-github-actions` actions.

  - `lockfile-audit`: regression-only gate against `pnpm-lock.yaml` changes — fails only when a change introduces a security advisory that wasn't already present at the base commit, so pre-existing advisories elsewhere don't block unrelated PRs.
  - `lockfile-audit-fix`: runs `pnpm audit --fix` against `pnpm-lock.yaml` for a standalone scheduled/dispatched workflow, verifying the result installs and reporting what changed (including whether any published package's runtime dependencies were touched). Doesn't commit or open a PR itself — pairs with a caller-provided commit/PR step.
  - `create-signed-pr`: commits a known, bounded list of file paths via GitHub's Git Data API and idempotently creates or updates a pull request for them, producing Verified (signed) commits with `GITHUB_TOKEN`/a GitHub App token — no `git commit` locally, no third-party action dependency. Pairs with `lockfile-audit-fix`.
  - `lint-github-actions`: runs zizmor's security audit against workflows and action definitions in a single step, so a caller adopts this repo's own supply-chain CI lint baseline without wiring it up manually.
