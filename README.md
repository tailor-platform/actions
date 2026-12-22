# Tailor Platform Actions

Reusable GitHub Actions for [Tailor Platform](https://tailor.tech/).

## Versioning

Pin usage to a major tag (e.g. `tailor-platform/actions/deploy@v2`) or a full commit
SHA — see each release's notes for the exact SHA. `v2` targets the Tailor Platform
SDK's `tailor` CLI. If you're still on the SDK's pre-rename `tailor-sdk` CLI, use `@v1`
instead; that line is maintained on the [`maintenance/v1`](https://github.com/tailor-platform/actions/tree/maintenance/v1)
branch, not `main`.

## ERD schema comment

Each run hides the earlier ERD comments as outdated and posts a new one. Pass `sticky: true` to update the newest ERD comment in place instead.

## GitHub Enterprise Server

Actions that call the GitHub API, directly or through `gh`, use the API of the host the
workflow runs on (`GITHUB_API_URL`, `GITHUB_SERVER_URL`), so they can run on GitHub Enterprise
Server. Steps that run `gh` or `jq` need them installed on the runner, and actions hosted on
github.com, these included, must be made available on the server (GitHub Connect or
`actions-sync`).

`deploy`, `plan`, and `preview-deploy` use `actions/cache` v6 for the [bundle cache](#bundle-cache),
so make it available on the server as well. Where the server's Actions cache is unavailable,
restoring and saving the bundle cache only log a warning.

GitHub Enterprise Server has no pull request artifacts, so `pr-artifact: true` on `plan` and
`preview-comment` publishes nothing there and logs a warning instead.

`erd-schema-export` and `erd-schema-preview` automatically use `upload-artifact` v3.2.2 on
GitHub Enterprise Server, where v4 and later are unsupported. Each preview is a ZIP containing
a self-contained HTML file. Download the ZIP from the workflow run, extract it, and open the
HTML locally. GitHub.com and Enterprise Cloud on `*.ghe.com` keep the unzipped HTML previews.

On GitHub Enterprise Server, `erd-schema-comment` requires `preview-artifact-names`, a JSON
array of candidate filenames matching the preview jobs' `preview-artifact-name` inputs:

```yaml
- uses: tailor-platform/actions/erd-schema-comment@v2
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    preview-artifact-names: '["tailordb.html", "analyticsdb.html"]'
```

Run the comment action after the preview jobs finish. It lists candidate names with links
to the run page because v3 artifacts reach the REST API only after the entire run completes.
Irrelevant namespaces produce no artifact, so a candidate may be absent from the completed
run. Pass `[]` when there are no candidates. This input is ignored on GitHub.com and
Enterprise Cloud, where the comment still discovers and links uploaded artifacts directly.

## Actions

### [`deploy`](deploy/README.md)

Deploy an application to Tailor Platform. Handles token acquisition, code generation, and deployment.

The action targets the workspace by `workspace-id` only. Workspace creation/provisioning happens outside this action (e.g. via the Tailor Platform console or CLI). Pass the workspace ID from a GitHub Environment variable (`vars.TAILOR_PLATFORM_WORKSPACE_ID`).

**Prerequisites:** The caller is responsible for checkout, Node.js setup, package manager setup, and dependency installation. This keeps the action package-manager agnostic.

#### Usage

```yaml
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version-file: package.json
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - uses: tailor-platform/actions/deploy@v2
        with:
          workspace-id: ${{ vars.TAILOR_PLATFORM_WORKSPACE_ID }}
          platform-client-id: ${{ secrets.TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID }}
          platform-client-secret: ${{ secrets.TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET }}
```

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `workspace-id` | Yes | | Workspace ID (from a GitHub Environment variable, e.g. `vars.TAILOR_PLATFORM_WORKSPACE_ID`) |
| `working-directory` | No | `.` | Working directory (for monorepo setups) |
| `bundle-cache` | No | `true` | Restore the [bundle cache](#bundle-cache) before deploying, and save it on `push`, `workflow_dispatch`, and `schedule` runs of a branch. `false` does neither. |
| `platform-client-id` | Yes | | OAuth2 client ID for machine user |
| `platform-client-secret` | Yes | | OAuth2 client secret for machine user |

#### Bundle cache

`tailor deploy` bundles the application's function code and keeps the bundles in `.tailor/cache` (under `TAILOR_BUILD_OUTPUT_DIR` when set) to skip unchanged ones next time. `deploy`, `plan`, and `preview-deploy` restore that directory with `actions/cache` before bundling. `deploy` and `plan` save it right after bundling, even when the deployment fails, on `push`, `workflow_dispatch`, and `schedule` runs of a branch, and only when the bundles changed. Pull request runs only restore: a cache saved there could be restored only by that pull request, while the one saved on its base branch serves every pull request.

The cache key holds a hash of the lockfile, which the SDK uses to discard the whole cache. Each saved entry counts toward the repository's Actions cache limit. Set `bundle-cache: false` to turn this off.

#### Outputs

| Name | Description |
|------|-------------|
| `workspace-id` | Workspace ID passed in |
| `app-urls` | JSON object mapping every application name in the workspace to its base URL, for example `{"core":"https://core.example.com","portal":"https://portal.example.com"}`. `{}` when there are no applications. |
| `console-urls` | JSON object mapping application names to Console URLs; `{}` when unavailable. Uses `TAILOR_PLATFORM_CONSOLE_URL`, otherwise the origin of `TAILOR_PLATFORM_URL` with its first hostname label replaced by `console`, otherwise `https://console.tailor.tech`. No additional API lookup. |
| `result` | The JSON that `tailor deploy --json` printed, exactly as the SDK printed it. Its structure depends on the SDK version, so read only the fields that you need and allow for them to be missing. |
| `app-url` | **Deprecated**, will be removed in the next major version. Application URL (GraphQL endpoint) of the deployed workspace. Available to subsequent steps, e.g. for passing to a static website build slot. |
| `frontend-urls` | **Deprecated**, will be removed in the next major version. JSON object mapping all static website names in the workspace to URLs, e.g. `{"web":"https://web.example.com"}`. `{}` when no static websites exist. |

#### Secrets and variables setup

```bash
# Machine user credentials (repository or environment secrets)
gh secret set TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID
gh secret set TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET

# Workspace ID (GitHub Environment variable — one per environment)
gh variable set TAILOR_PLATFORM_WORKSPACE_ID --env production
```

#### Scaffold with Tailor SDK CLI

The [`tailor setup`](https://github.com/tailor-platform/sdk) command generates a workflow file using this action together with the [`install`](#install) action, with package manager auto-detection.

---

### [`plan`](plan/action.yaml)

Show planned changes against the target workspace. The action merges the base branch and runs `tailor deploy --dry-run --yes --json` once. It renders the job log, step summary, PR comment, and destructive-change warning from that result. CLI diagnostics and the original dry-run exit status are preserved. The folded output uses the JSON report, so it does not reproduce text-only detail lines such as application HTTP adapter sub-diffs.

The action targets the workspace by `workspace-id` only. When `workspace-id` is empty (workspace not yet provisioned), the action skips the dry-run and reports that the workspace is not provisioned yet — the job succeeds. This covers pull requests opened before the workspace is created and its ID is set.

**Prerequisites:** Same as `deploy` - checkout, Node.js setup, package manager setup, and dependency installation.

#### Usage

```yaml
jobs:
  plan:
    runs-on: ubuntu-latest
    if: github.event_name == 'pull_request'
    environment: production
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version-file: package.json
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - uses: tailor-platform/actions/plan@v2
        with:
          workspace-id: ${{ vars.TAILOR_PLATFORM_WORKSPACE_ID }}
          label: production
          platform-client-id: ${{ secrets.TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID }}
          platform-client-secret: ${{ secrets.TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `workspace-id` | No | | Workspace ID to run dry-run against (from a GitHub Environment variable, e.g. `vars.TAILOR_PLATFORM_WORKSPACE_ID`). When empty, the dry-run is skipped and the action reports that the workspace is not provisioned yet. |
| `label` | No | | Human-readable label for the PR comment heading and marker (e.g. the workspace name). Falls back to `workspace-id`, then `"workspace"`. |
| `working-directory` | No | `.` | Working directory (for monorepo setups) |
| `bundle-cache` | No | `true` | Restore the [bundle cache](#bundle-cache) before the dry-run, and save it on `push`, `workflow_dispatch`, and `schedule` runs of a branch. `false` does neither. |
| `platform-client-id` | Yes | | OAuth2 client ID for machine user |
| `platform-client-secret` | Yes | | OAuth2 client secret for machine user |
| `github-token` | No | | GitHub token for commenting on PR, also used to fetch the base branch so the checkout can use `persist-credentials: false`. When omitted, no PR comment is posted (step summary only) and the fetch relies on the credentials the checkout persisted. |
| `sticky` | No | `false` | Set to `true` to update the newest comment for this `label` in place instead of hiding earlier comments and posting a new one. |
| `pr-artifact` | No | `false` | Set to `true` to also publish the whole plan to the pull request's Artifacts tab and link it from the comment (see [Pull request artifact](#pull-request-artifact)). Needs `github-token`. |

#### Outputs

| Name | Description |
|------|-------------|
| `workspace-id` | Workspace ID passed in (empty when not provisioned yet) |
| `exit-code` | Exit code of the dry-run (empty when skipped) |

#### Step summary

The action always writes the result to the job's step summary (status emoji, workspace identifier, and the full output in a `<details>` block). This is the primary signal when the action runs outside of a pull request (e.g. on a tag push for deploy approval).

#### PR Comment

When `github-token` is provided and the event is a pull request, the action posts a comment with the dry-run output:

- ✅ **Success**: Shows the planned changes
- ❌ **Failure**: Shows the error output

When the plan deletes or replaces resources, the comment shows a warning above the folded output. It lists the deletions and the replacements separately, with their counts and up to 50 resource names each. When the plan lists fewer names than its counts, it shows the counts alone, and when the JSON plan cannot be read at all, it says "Could not read the JSON plan". The folded output is a flat list of the plan's resources, without the SDK's per-type headings or text-only sub-diffs. The warning does not change the job's result.

When `workspace-id` is not set, no PR comment is posted — the step summary records the "not yet provisioned" state instead.

The comment is keyed per workspace via a `<!-- tailor-plan: KEY -->` marker (`KEY` is the `label` input if provided, otherwise `workspace-id`, otherwise `"workspace"`), so multiple environments can post separate comments on the same PR. On each run the earlier comments with the same marker are hidden as outdated and a new comment is posted, so every run keeps its own comment. Set `sticky: true` to update the newest comment in place instead.

#### Pull request artifact

With `pr-artifact: true`, the action also publishes the plan, with its output untruncated, as the Markdown artifact `plan KEY` of the pull request's head commit, and adds a link to it below the comment's folded output. [Pull request artifacts](https://docs.github.com/en/pull-requests/reference/pull-request-artifacts) are a GitHub.com feature in public preview: only people who enabled it in Feature preview see the Artifacts tab, and the step summary keeps the full plan for everyone else. Each run adds a version to the same artifact, and every comment links that artifact, not a version of its own; set `sticky: true` to keep one comment that each run updates. An artifact name holds letters, digits, and combining marks, joined by spaces, `.`, `-`, or `_`: other characters in `KEY` are replaced, and a checksum of `KEY` is appended, so that two keys never share an artifact. A publish that fails, or runs on GitHub Enterprise Server, only logs a warning and leaves the link out. On a self-hosted runner, publishing needs jq 1.6 or later.

---

### [`setup`](setup/action.yaml)

Set up the Tailor Platform toolchain (Node.js and package manager). Does not install project dependencies — use the [`install`](#install) action for that.

With `yarn`, it installs Corepack from the npm registry and uses it to run the Yarn version that `packageManager` or `devEngines.packageManager` (an object, not an array) in `package.json` declares, or Yarn 1 when neither does. Corepack downloads that version from `repo.yarnpkg.com` (Yarn 2 and later) or `registry.yarnpkg.com` (Yarn 1), so the runner needs access to them.

---

### [`generate-check`](generate-check/action.yaml)

Run `tailor generate` and fail if it produces uncommitted changes. Catches generated files (seed data, enum constants, etc.) that were regenerated but not committed.

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `package-manager` | Yes | | Package manager (`pnpm`, `npm`, `yarn`, or `bun`) |
| `working-directory` | No | `.` | Working directory (for monorepo setups) |
| `ignore` | No | | Newline-separated list of file paths to exclude from the check (e.g. `.npmrc` created by earlier steps) |

---

### [`tag-guard`](tag-guard/action.yaml)

Guard that a pushed tag is reachable from a target branch before allowing a deploy to proceed. Skips gracefully when the tag is outside the branch (not an error). The caller must check out the repository with full history (`fetch-depth: 0`).

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `target-branch` | Yes | | Branch the tag must be reachable from (e.g. `main`) |
| `github-token` | No | | Token used only to fetch the target branch, so the checkout can use `persist-credentials: false`. When empty, the fetch relies on the credentials the checkout persisted |

---

### [`drift-check`](drift-check/action.yaml)

Detect drift between the generated GitHub Actions workflows and the current config/repo state. Drift findings emit `::warning::` annotations and write a step summary without failing the job by default. Set `fail-on-drift` to `true` to fail on unsuppressed findings. Execution and configuration errors always fail the job.

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `package-manager` | Yes | | Package manager (`pnpm`, `npm`, `yarn`, or `bun`) |
| `working-directory` | No | `.` | Working directory (for monorepo setups) |
| `ignore` | No | | Comma-separated drift rule keys to suppress (e.g. `"default-branch,template-version"`). Each warning includes its rule key |
| `fail-on-drift` | No | `false` | Fail the job when the check finds unsuppressed workflow drift |

---

### [`env-check`](env-check/action.yaml)

Report the GitHub variables and secrets a job reads that have no value. For each listed name, set an `env` entry of that name on the step to `true` or `false`, whether the value is non-empty, so the step never sees the value itself. When a required name has no value, the step fails with one `::error::` that names every empty one and points to `tailor setup ci env`; with `package-manager`, it also prints the output of `tailor setup ci env` for the environment from the installed CLI. Empty optional names are logged on one line without an annotation.

#### Usage

```yaml
- uses: tailor-platform/actions/env-check@v2
  env:
    TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET: ${{ secrets.TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET != '' }}
    TAILOR_PLATFORM_WORKSPACE_ID: ${{ vars.TAILOR_PLATFORM_WORKSPACE_ID != '' }}
    TAILOR_SLACK_BOT_TOKEN: ${{ secrets.TAILOR_SLACK_BOT_TOKEN != '' }}
  with:
    environment: production
    package-manager: pnpm
    required: |
      TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET
      TAILOR_PLATFORM_WORKSPACE_ID
    optional: |
      TAILOR_SLACK_BOT_TOKEN
```

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `environment` | No | | GitHub Environment the job runs in, named in the report and passed to `tailor setup ci env --environment`; empty for a job without one. Only letters, numbers, `.`, `_`, `/`, and `-` are accepted |
| `required` | No | | Newline-separated names that must have a value |
| `optional` | No | | Newline-separated names that may be empty |
| `fail-on-missing` | No | `true` | Fail the job when a required name has no value; when `false`, report it as a warning |
| `package-manager` | No | | Package manager (`pnpm`, `npm`, `yarn`, or `bun`) that runs the installed `tailor` CLI; leave it empty in a job that does not install the SDK |

---

### [`seed-validate`](seed-validate/action.yaml)

Validate seed data against the generated schema, detecting JSONL records that do not match their target type. Requires `tailor generate` to have run first.

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `working-directory` | No | `.` | Working directory (for monorepo setups) |

---

### [`staticwebsite-deploy`](staticwebsite-deploy/action.yaml)

Deploy a built static website to Tailor Platform and output its public URL. Run this after the `deploy` action in the same job (authentication is reused).

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `workspace-id` | Yes | | Workspace ID (from a GitHub Environment variable, e.g. `vars.TAILOR_PLATFORM_WORKSPACE_ID`) |
| `name` | Yes | | Static website name as defined in `tailor.config.ts` |
| `dist-dir` | Yes | | Path to the built static website files |
| `working-directory` | No | `.` | Working directory (for monorepo setups) |
| `package-manager` | No | | Package manager (`pnpm`, `npm`, `yarn`, or `bun`). Defaults to `npx`. |

#### Outputs

| Name | Description |
|------|-------------|
| `site-url` | Public URL of the deployed static website |

---

### [`notify`](notify/action.yaml)

Send a deployment notification. Currently supports Slack via Bot token and channel ID.

#### Usage

```yaml
    steps:
      # ... deploy steps ...
      - if: always()
        uses: tailor-platform/actions/notify@v2
        with:
          provider: slack
          status: ${{ job.status }}
          workspace-name: my-app-prod
          slack-channel-id: ${{ vars.SLACK_DEPLOY_CHANNEL_ID }}
          slack-token: ${{ secrets.SLACK_BOT_TOKEN }}
```

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `provider` | Yes | | Notification provider. Currently only `slack` is supported. |
| `status` | Yes | | Deployment status. Accepts `success`, `failure`, or `cancelled` (any non-`success` value is reported as a failure). Pass `${{ job.status }}`. |
| `workspace-name` | No | | Workspace name shown in the message |
| `slack-channel-id` | No | | Slack channel ID. When empty, the notification is silently skipped. |
| `slack-token` | No | | Slack Bot token with `chat:write` permission. When empty, the notification is silently skipped. |

---

### [`preview-deploy`](preview-deploy/README.md)

Deploy a per-PR preview workspace. On the first push to a PR the workspace is created; subsequent pushes reuse the existing workspace (identified by the workspace ID recorded in the PR comment by `preview-comment`). Run on `pull_request` events (not `closed`).

**Prerequisites:** Same as `deploy` — checkout, Node.js, package manager, and dependency installation.

#### Usage

```yaml
jobs:
  preview:
    runs-on: ubuntu-latest
    if: github.event.action != 'closed' && !github.event.pull_request.draft
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version-file: package.json
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - id: preview
        uses: tailor-platform/actions/preview-deploy@v2
        with:
          workspace-name-prefix: my-app
          region: us-west
          organization-id: ${{ vars.TAILOR_PLATFORM_ORGANIZATION_ID }}
          ttl: 7d
          platform-client-id: ${{ secrets.TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID }}
          platform-client-secret: ${{ secrets.TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
      - uses: tailor-platform/actions/preview-comment@v2
        with:
          workspace-id: ${{ steps.preview.outputs.workspace-id }}
          workspace-name: ${{ steps.preview.outputs.workspace-name }}
          status: ${{ job.status }}
          app-urls: ${{ steps.preview.outputs.app-urls }}
          console-urls: ${{ steps.preview.outputs.console-urls }}
          timezones: UTC,Asia/Tokyo
          github-token: ${{ secrets.GITHUB_TOKEN }}
          mention: "true"
```

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `workspace-name-prefix` | Yes | | Prefix for the workspace name. The full name is `{prefix}-pr-{PR number}` (max 57 chars). |
| `region` | Yes | | Workspace region for creation (e.g. `us-west`, `asia-northeast`). Only used on first run. |
| `organization-id` | No | | Organization ID for workspace creation. Defaults to `TAILOR_PLATFORM_ORGANIZATION_ID` env var. |
| `folder-id` | No | | Folder ID for workspace creation |
| `ttl` | No | | Duration (e.g. `7d`, `24h`) after which the workspace can be deleted by `preview-cleanup`'s `prune-expired`. Every push restarts it, so it counts from the last push. Empty records no expiry and leaves an existing workspace's expiry untouched. |
| `working-directory` | No | `.` | Working directory (for monorepo setups) |
| `package-manager` | No | | Package manager (`pnpm`, `npm`, `yarn`, or `bun`). Defaults to `npx`. |
| `bundle-cache` | No | `true` | Restore the [bundle cache](#bundle-cache) that `deploy` or `plan` saved on the base branch before deploying. `false` skips it. |
| `platform-client-id` | Yes | | OAuth2 client ID for machine user |
| `platform-client-secret` | Yes | | OAuth2 client secret for machine user |
| `github-token` | Yes | | GitHub token for reading PR comments to find an existing workspace ID |

#### Outputs

| Name | Description |
|------|-------------|
| `workspace-id` | Workspace ID of the preview deployment |
| `workspace-name` | Full workspace name (e.g. `my-app-pr-42`) |
| `app-urls` | JSON object mapping every application name in the workspace to its base URL, for example `{"core":"https://core.example.com","portal":"https://portal.example.com"}`. `{}` when there are no applications. |
| `console-urls` | JSON object mapping application names to Console URLs; `{}` when unavailable. Uses `TAILOR_PLATFORM_CONSOLE_URL`, otherwise the origin of `TAILOR_PLATFORM_URL` with its first hostname label replaced by `console`, otherwise `https://console.tailor.tech`. No additional API lookup. |
| `result` | The JSON that `tailor deploy --json` printed, exactly as the SDK printed it. Its structure depends on the SDK version, so read only the fields that you need and allow for them to be missing. |
| `app-url` | **Deprecated**, will be removed in the next major version. Application URL (GraphQL endpoint) of the preview workspace |
| `frontend-urls` | **Deprecated**, will be removed in the next major version. JSON object mapping all static website names in the workspace to URLs, e.g. `{"web":"https://web.example.com"}`. `{}` when no static websites exist. |

---

### [`preview-comment`](preview-comment/action.yaml)

Post a PR comment with preview deployment status, workspace ID, application URLs, expiry, and optional @mention. Typically called after `preview-deploy`. The comment is keyed by workspace name so multiple preview environments can coexist on one PR. Each call hides the earlier comments of the same workspace as outdated and posts a new one; `preview-deploy` and `preview-cleanup` read the workspace ID from the newest of them. Set `sticky: true` to update the newest comment in place instead.

When the workspace has an expiry (`ttl` given to `preview-deploy`), the comment gains an `Expires` row that lists it once per timezone, one under the other. `timezones: UTC,Asia/Tokyo` gives the cell `2026-10-27 12:00 UTC` and, on the next line, `2026-10-27 21:00 Asia/Tokyo`. The comment is rebuilt on every push, so the row follows the expiry that each push restarts. `preview-comment` reads the expiry itself with `tailor workspace get --json` (CLI 2.16.0 or later), using the `tailor` runner and login that `preview-deploy` set up earlier in the same job; without them, or for a workspace with no expiry, the row is left out. No row is shown when `status` is `deleted`.

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `workspace-id` | Yes | | Workspace ID of the preview deployment |
| `workspace-name` | Yes | | Workspace name (from `preview-deploy` output) |
| `status` | Yes | | Deployment status: `success`, `failure`, or `deleted` |
| `app-urls` | No | `{}` | Application names mapped to URLs as a JSON object. Shows one named row per application; takes precedence over `app-url` when non-empty. |
| `console-urls` | No | `{}` | Application names mapped to Console URLs as a JSON object. Adds one `Console URL (name)` row per application. |
| `app-url` | No | | Application URL to show when `app-urls` is empty |
| `working-directory` | No | `.` | Working directory the `tailor` CLI is run from to read the expiry (for monorepo setups). Same as the one given to `preview-deploy`. |
| `timezones` | No | `UTC` | IANA timezone names to show the expiry in, separated by commas or newlines, shown one under the other in the order given (e.g. `UTC,Asia/Tokyo`). An unknown name is skipped with a warning; if none is valid, `UTC` is used. Only used when the workspace has an expiry. |
| `github-token` | Yes | | GitHub token with `pull-requests: write` |
| `sticky` | No | `false` | Set to `true` to update the newest comment for this workspace in place instead of hiding earlier comments and posting a new one. |
| `mention` | No | | Set to `"true"` to @mention the commit author (falls back to PR author if commit is by a bot) |
| `pr-artifact` | No | `false` | Set to `true` to also publish the comment's table, and the changes `deploy-result` lists, as the artifact `preview <workspace-name>` of the pull request's head commit, and link it from the comment. Only a `success` status publishes. The changes appear only in the artifact, so only people who enabled the feature preview see them. The name and a failed publish are handled as for `plan`'s [pull request artifact](#pull-request-artifact). |
| `deploy-result` | No | | The `result` output of `preview-deploy`. With `pr-artifact`, the artifact lists what a successful deploy applied (SDK 2.57.0 or later; earlier versions give only the totals). |

---

### [`check-licenses`](check-licenses/action.yaml)

Check that all dependencies use allowed licenses, based on the Google [licenseclassifier](https://github.com/google/licenseclassifier) categories (`reciprocal`, `notice`, `unencumbered`). Fails the job when a dependency's license isn't in the allowed set.

**Prerequisites:** The caller is responsible for checkout, Node.js setup, pnpm setup, and dependency installation.

#### Usage

```yaml
jobs:
  check-licenses:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version-file: package.json
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - uses: tailor-platform/actions/check-licenses@v2
        with:
          license-groups: ${{ vars.LICENSE_GROUPS }}
          additional-licenses: ${{ vars.ALLOWED_LICENSES }}
          denied-licenses: ${{ vars.DENIED_LICENSES }}
          # examples/nextjs-app pulls in @img/sharp-libvips-* (LGPL-3.0-or-later)
          # transitively via next's built-in image optimization, used
          # unmodified as a prebuilt binary — the standard case LGPL's
          # dynamic-linking allowance covers.
          package-exceptions: |
            {"LGPL-3.0-or-later": [["nextjs-app", "next"]]}
```

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `license-groups` | No | `reciprocal,notice,unencumbered` | Which Google licenseclassifier categories to allow. Comma- or newline-separated. Including `reciprocal` (weak-copyleft licenses like MPL/EPL/CDDL) is a licensing-policy decision, not a fixed fact, so it's configurable rather than hardcoded — source it from a `LICENSE_GROUPS` GitHub Variable. |
| `additional-licenses` | No | | Extra individually-allowed SPDX license identifiers, beyond the selected `license-groups`. Comma- or newline-separated. Source this from an `ALLOWED_LICENSES` GitHub Variable (organization-level, Terraform-managed) so every consuming repo shares one allowlist. |
| `denied-licenses` | No | | SPDX license identifiers to remove from the allow set, even if they belong to a selected group. Comma- or newline-separated. Source this from a `DENIED_LICENSES` GitHub Variable, kept alongside `LICENSE_GROUPS` / `ALLOWED_LICENSES` even while empty, so denying a license later is a Variable update, not a workflow edit. |
| `package-exceptions` | No | | Approve specific dependency routes to an otherwise-disallowed license, independent of the inputs above. A JSON object mapping a license string to an array of dependency chains — see [Package exceptions](#package-exceptions) below. Unlike the other inputs, this one is tied to one repo's specific dependency tree, so declare it directly in that repo's workflow instead of a shared GitHub Variable. |
| `working-directory` | No | `.` | Working directory (for monorepo setups) |

#### Package exceptions

Allowing a license outright (`additional-licenses`) silently blesses every future dependency under that license — approving one package's LGPL-licensed prebuilt binary shouldn't approve LGPL in general. `package-exceptions` instead approves a specific **route** to a license, expressed as a dependency chain:

```json
{ "LGPL-3.0-or-later": [["nextjs-app", "next"]] }
```

Each chain is an ordered list of package names (the workspace project name first; `*` globs allowed elsewhere). A package can be reached multiple ways (e.g. two different workspace projects both depending on it) — `pnpm why <package> --recursive --json` finds every such route, and the package is excused only if **every** route matches some declared chain; approving one route never excuses a different, unreviewed route to the same package. Within a route, other dependencies may appear between the chain's listed names, and the chain doesn't need to end at the violating package itself: `["nextjs-app", "next"]` approves this license for anything reached via `nextjs-app`'s use of `next`, not one exact package — useful since a native dependency like `sharp`/`libvips` ships a different package name per OS/arch (`@img/sharp-libvips-linux-x64`, `@img/sharp-libvips-darwin-arm64`, ...); one chain covers all of them without enumerating every platform variant.

#### Managing the allowlist

`license-groups`, `additional-licenses`, and `denied-licenses` are policy decisions shared across repos, not implementation details — they live in GitHub Variables rather than in this action's code, so they can change without a workflow edit or a new action release. Managed via Terraform as single **organization-level** variables so the values aren't duplicated per repo:

```hcl
resource "github_actions_organization_variable" "license_groups" {
  variable_name = "LICENSE_GROUPS"
  visibility    = "selected"
  selected_repository_ids = [
    data.github_repository.erp_kit.repo_id,
    data.github_repository.sdk.repo_id,
    data.github_repository.app_shell.repo_id,
  ]
  value = "reciprocal,notice,unencumbered"
}

resource "github_actions_organization_variable" "allowed_licenses" {
  variable_name = "ALLOWED_LICENSES"
  visibility    = "selected"
  selected_repository_ids = [
    data.github_repository.erp_kit.repo_id,
    data.github_repository.sdk.repo_id,
    data.github_repository.app_shell.repo_id,
  ]
  value = "BlueOak-1.0.0,WTFPL,Unknown,OFL-1.1"
}

# Empty for now — kept so denying a specific license later is a value
# update here, not a new input wired through every consuming workflow.
resource "github_actions_organization_variable" "denied_licenses" {
  variable_name = "DENIED_LICENSES"
  visibility    = "selected"
  selected_repository_ids = [
    data.github_repository.erp_kit.repo_id,
    data.github_repository.sdk.repo_id,
    data.github_repository.app_shell.repo_id,
  ]
  value = ""
}
```

`package-exceptions` isn't managed this way — see the Usage example above.

---

### [`lockfile-audit`](lockfile-audit/action.yaml)

Regression-only gate against `pnpm-lock.yaml` changes: fails only when a pull request or push introduces a security advisory that wasn't already present in the lockfile at the base commit. Pre-existing advisories elsewhere in the lockfile don't block unrelated changes — pair this with a scheduled `pnpm audit --fix` workflow (run independent of any PR) to clear those over time.

If the base lockfile cannot be audited, the action restores HEAD and requires a clean full HEAD audit at `audit-level` instead. Existing advisories at that severity then fail because the comparison cannot establish that they are pre-existing. A missing or unreachable base commit still follows the documented skip/error rules below.

**Prerequisites:** The caller is responsible for checkout (with `fetch-depth: 0` — the base commit's lockfile must be reachable) and pnpm setup. `pnpm audit` resolves advisories from the lockfile alone, so no dependency install is needed. A resolved base commit that isn't reachable in the checkout (most commonly a missing `fetch-depth: 0`) fails the job outright rather than silently skipping — silently no-op'ing would defeat the gate for exactly the callers who most need it.

#### Usage

```yaml
jobs:
  lockfile-audit:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: pnpm/action-setup@v4
        with:
          run_install: false
      - uses: tailor-platform/actions/lockfile-audit@v2
```

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `audit-level` | No | `moderate` | Minimum severity to report, passed through to `pnpm audit --audit-level`. One of `low`, `moderate`, `high`, `critical`. |
| `base-sha` | No | | Commit to diff the lockfile against, overriding the default auto-detection (the pull request's base commit, or the pushed ref's previous tip). Mainly for `workflow_dispatch` runs, where neither of those is available from the event payload. |
| `working-directory` | No | `.` | Working directory containing `pnpm-lock.yaml` (for monorepo setups) |

---

### [`lockfile-audit-fix`](lockfile-audit-fix/action.yaml)

Runs `pnpm audit --fix` against `pnpm-lock.yaml` (update mode, falling back to override mode when update alone can't clear an advisory), verifying the result still installs before keeping it. Meant for a standalone scheduled/dispatched workflow that clears pre-existing advisories independent of any specific PR — pair with `lockfile-audit`'s regression-only gate, which only blocks *new* advisories.

Supports both the default lockfile format (`lockfileVersion: '9.0'`) and pnpm's experimental v13 format (`lockfile.format: v13` in `pnpm-workspace.yaml`). If the format differs before and after the fix, `runtime-deps-changed` and `changed-names` list every non-private project that has runtime dependencies, since the two formats can't be compared line by line.

This action does not commit or open a pull request; it only fixes workspace lockfiles in the working tree and reports what changed. Pair it with a commit/PR step of your own so you control where a changeset gets inserted (if `runtime-deps-changed` calls for one).

It also cleans up after override mode's own accumulation: when repeated runs leave multiple `pnpm.overrides`/`pnpm-workspace.yaml overrides:` selectors for the same package as GHSA advisory ranges and patched versions get revised over time, an entry is dropped only when another surviving entry for the same package covers a superset version range and pins to the same or a newer version (so no fix coverage is lost) — and separately, an entry whose target package no longer appears anywhere in the dependency tree is dropped outright, since it protects nothing. Removal overrides whose value is `-` are preserved because that absence is intentional. To pin a package ahead of it actually landing in the tree (so it isn't pruned as orphaned), add a `# keep-override: <reason>` comment directly above the entry in `pnpm-workspace.yaml` — there's no equivalent for `package.json`'s `pnpm.overrides`, since JSON has no comments.

The action also trial-removes simple range overrides from `pnpm-workspace.yaml` (the forms `pnpm audit --fix` writes: `foo@<1.2.3`, `foo@<=1.2.3`, `foo@>=1.0.0`, `foo@>=1.0.0 <1.2.3`, with an exact, `^` or `~` replacement version), even if their package still appears elsewhere in the graph. It sorts the eligible entries and tries them one at a time, because a removal is kept only if every removed entry is neutral and usually only one or two are, so a batch would almost always be rejected. A run stops after `override-trial-limit` pnpm trials (eight by default, 30 seconds per trial at most). On GitHub Actions the starting point moves by that many entries per workflow run number and wraps around, so consecutive runs reach every candidate even when none publishes a change; a rerun of the same run number tries and removes the same entries. Two overrides that are neutral only when removed together are not found. The log reports candidates left unresolved by the trial budget. A removal is retained only if regenerating the lockfiles leaves every locked dependency graph unchanged, and publication still requires a frozen install and a full audit. An entry marked `# keep-override:` is never trialed, and neither is an override added or raised during the same run: it would be neutral for the lock it was just applied to, so it would be dropped in the PR that adds it. Only entries that were already in the file with the same replacement version are trialed, so a pin that matters should carry `# keep-override:`. This checks the current locked graph, not a future re-resolution; review the generated PR. It does not change `package.json` overrides.

If the initial audit reports advisories at `audit-level` and the fix leaves the workspace unchanged, the action skips the range override trials and returns `changed=false`. The full audit gate still applies to any result with changes.

When a scheduled workflow uses `create-signed-pr` to update the same pull request from the base branch on each run, the pull request shows the removals from the latest run that published changes. A later run can replace previously proposed removals as the candidate window rotates.

It also inserts a `# Renovate security update: <entry>` comment directly above every version-pinned `pnpm-workspace.yaml` `minimumReleaseAgeExclude` entry that doesn't already have one — `pnpm audit --fix`/`pnpm install` add these `minimumReleaseAge`-bypass entries with no comment at all, but some callers run a separate, always-on policy check that requires this marker on every version-pinned entry as a sign that the bypass was added through this automated flow rather than by hand.

Workspace membership comes from pnpm for the selected `working-directory`, not a repository-wide file search. All member `package.json` files participate in snapshots, rollback, and change detection. Before returning a changed result, the action runs `pnpm install --frozen-lockfile --ignore-scripts`, confirms publication files remain unchanged, and requires a successful full `pnpm audit` at `audit-level`. Remaining advisories at that severity, audit errors, workspace membership changes, and required deletions restore the original files and fail without outputs. Append any generated changeset paths to `changed-files` (for example, a multiline `paths` input containing `${{ steps.fix.outputs.changed-files }}` followed by `.changeset/audit-fix.md`). Publish the entire `changed-files` list from a successful invocation; do not filter out child manifests. Paths use `GITHUB_WORKSPACE` as the repository root (or Git's root outside Actions), so separate root/website invocations stay scoped independently. The action preserves pnpm's audit fixes, including peer range changes, without adding its own range bumps.

**Prerequisites:** The caller is responsible for checkout and pnpm setup.

#### Usage

```yaml
jobs:
  lockfile-audit-fix:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with:
          run_install: false
      - uses: tailor-platform/actions/lockfile-audit-fix@v2
        id: fix
      # publish every path in steps.fix.outputs.changed-files together when changed is true
```

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `audit-level` | No | `moderate` | Minimum severity to report, passed through to `pnpm audit --audit-level`. One of `low`, `moderate`, `high`, `critical`. |
| `override-trial-limit` | No | `8` | Maximum pnpm trials per run when trial-removing range overrides from `pnpm-workspace.yaml` (up to 30 seconds each). Raise it to reach all candidates in fewer runs; `0` disables the cleanup. |
| `working-directory` | No | `.` | Working directory containing `pnpm-lock.yaml` (for monorepo setups) |

#### Outputs

| Name | Description |
|------|-------------|
| `changed` | `'true'` if any workspace project's `pnpm-lock.yaml`, `pnpm-workspace.yaml`, and/or `package.json` changed — pnpm writes an override it can't express as a plain version bump to `pnpm-workspace.yaml` (creating it if it doesn't exist) or to `package.json`'s `pnpm.overrides`, depending on pnpm version and whether the repo already has a `pnpm-workspace.yaml` |
| `changed-files` | Newline-separated repo-root-relative existing workspace manifests, lockfiles, and root configuration files to publish together; empty when unchanged. Includes unchanged files needed for the verified state. |
| `runtime-deps-changed` | `'true'` if any non-private package's runtime (non-dev) dependencies changed, per the workspace project lockfiles — devDependencies-only and `pnpm-workspace.yaml`/`package.json`-overrides-only changes don't affect consumers |
| `changed-names` | Newline-separated names of packages whose runtime dependencies changed |
| `summary` | Markdown summary of fixed advisories, for use as a PR body |

---

### [`create-signed-pr`](create-signed-pr/action.yaml)

Commits a known, bounded list of file paths via GitHub's Git Data API (blob -> tree -> commit -> ref) and idempotently creates or updates a pull request for them — without running `git commit` locally or depending on a third-party action. Pair with `lockfile-audit-fix` (or any step that leaves modified files in the working tree) to open a PR for the result.

Commits created this way are automatically shown as "Verified" on GitHub when using the default `GITHUB_TOKEN` or a GitHub App installation token, satisfying a `required_signatures` branch protection rule with no GPG key material. A classic/fine-grained PAT still works but produces unsigned commits.

This is deliberately **not** a general-purpose alternative to [`peter-evans/create-pull-request`](https://github.com/peter-evans/create-pull-request): `paths` must be a known, caller-supplied list of files that already exist in the checkout (e.g. files a prior step just modified), not an arbitrary repo-wide diff — this action never inspects the working tree's git status, doesn't support deletions, and reads each listed path directly.

When pairing it with `lockfile-audit-fix`, pass its entire `changed-files` output to `paths`, including child manifests and per-project lockfiles. `create-signed-pr` does not discover workspace files or expand globs.

Each run re-parents the new commit on the base branch's *current* head and force-moves the target branch to it, so the branch always holds a single commit rebased on the latest base. A consequence: any commit a human pushed to that branch directly is discarded on the next run — same behavior as `peter-evans/create-pull-request`'s default mode.

**A pull request created with the default `GITHUB_TOKEN` does not trigger `pull_request`-triggered workflows** (GitHub suppresses recursive workflow runs from its own token) — the created PR gets no CI. Use a GitHub App installation token instead if the PR needs to run your normal CI.

**Prerequisites:** The caller is responsible for checkout and setting up Node.js (e.g. `actions/setup-node`) — unlike `lockfile-audit`/`lockfile-audit-fix`, this action doesn't otherwise depend on pnpm. The token needs `contents: write` and `pull-requests: write` permissions, and the repository's **Settings → Actions → General → Workflow permissions → "Allow GitHub Actions to create and approve pull requests"** must be enabled — GitHub rejects PR creation from `GITHUB_TOKEN` with a 403 otherwise (confirmed against a real repository: the commit and branch are created successfully, and PR creation is the step that fails).

#### Usage

```yaml
jobs:
  lockfile-audit-fix:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: write
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with:
          run_install: false
      - uses: tailor-platform/actions/lockfile-audit-fix@v2
        id: fix
      - uses: tailor-platform/actions/create-signed-pr@v2
        if: steps.fix.outputs.changed == 'true'
        with:
          token: ${{ secrets.GITHUB_TOKEN }}
          paths: ${{ steps.fix.outputs.changed-files }}
          branch: chore/lockfile-audit-fix
          commit-message: "fix(deps): automated lockfile security fix"
          title: "fix(deps): automated lockfile security fix"
          body: ${{ steps.fix.outputs.summary }}
          labels: |
            security
```

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `token` | Yes | | GitHub token with `contents: write` and `pull-requests: write` permissions. `GITHUB_TOKEN` or a GitHub App installation token for Verified (signed) commits; a PAT works but produces unsigned commits. |
| `paths` | Yes | | Newline-separated list of repo-root-relative file paths to commit. Each must exist in the local checkout. |
| `branch` | Yes | | Branch to create or force-update with the new commit. |
| `base` | No | (repository default branch) | Base branch to commit onto and open the pull request against. |
| `commit-message` | Yes | | Commit message for the new commit. |
| `title` | Yes | | Pull request title. |
| `body` | No | `""` | Pull request body. |
| `labels` | No | `""` | Newline-separated list of labels to add to the pull request. Each label must already exist in the repository; a failure here is logged as a warning rather than failing the action, since the commit and PR are already created by this point. |
| `api-base-url` | No | `""` | Override the GitHub REST API base URL (e.g. for GHES, or to point at a test double). Defaults to `$GITHUB_API_URL`, then `https://api.github.com`. |

#### Outputs

| Name | Description |
|------|-------------|
| `changed` | `'true'` if a new commit was created (the tree differed from the base branch's) |
| `pull-request-number` | The pull request's number, or empty if none exists |
| `pull-request-url` | The pull request's URL, or empty if none exists |
| `commit-sha` | The new commit's sha, or empty if nothing changed |

---

### [`lint-github-actions`](lint-github-actions/action.yaml)

Run [zizmor](https://docs.zizmor.sh/)'s security audit — missing SHA pins, `pull_request_target` misuse, script injection via untrusted input, overly broad permissions, etc. — against this repository's workflows and action definitions.

**Prerequisites:** The caller is responsible for checkout.

#### Usage

```yaml
jobs:
  lint-github-actions:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
      - uses: tailor-platform/actions/lint-github-actions@v2
```

To lint only the workflow/action files changed in a PR instead of the whole
repository, pass `paths` — a list of paths forwarded as-is to zizmor, which
splits it on whitespace, so both space- and newline-separated lists work
(you can use whichever the upstream changed-files action produces). Guard
the step with `if:` so it's skipped when nothing matching changed — an empty
`paths` string is not the same as omitting it and would make zizmor fail
with no files to audit:

```yaml
jobs:
  lint-github-actions:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
      - uses: tj-actions/changed-files@v46
        id: changed
        with:
          files: |
            .github/workflows/**
            **/action.yaml
      - uses: tailor-platform/actions/lint-github-actions@v2
        if: steps.changed.outputs.any_changed == 'true'
        with:
          paths: ${{ steps.changed.outputs.all_changed_files }}
```

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `paths` | No | `.` | List of paths to audit — space- or newline-separated, either works. Defaults to the whole repository; pass the output of a changed-files action to lint only changed files. An empty string is not the same as omitting this input — it makes zizmor fail with no paths to audit, so guard the step with `if:` instead. |
| `zizmor-advanced-security` | No | `false` | Upload zizmor's findings to the repository's Security tab (GitHub Advanced Security) as SARIF instead of plain workflow annotations. Requires GHAS to be enabled on the repository. |
| `github-token` | No | `${{ github.token }}` | GitHub token for zizmor's online audits |

---

### [`preview-cleanup`](preview-cleanup/action.yaml)

Delete the preview workspace when a PR is closed. Reads the workspace ID from the newest PR comment posted by `preview-comment` and deletes the workspace. Run on `pull_request` `closed` events.

#### Usage

```yaml
jobs:
  preview-cleanup:
    runs-on: ubuntu-latest
    if: github.event.action == 'closed'
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version-file: package.json
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - uses: tailor-platform/actions/preview-cleanup@v2
        with:
          workspace-name-prefix: my-app
          platform-client-id: ${{ secrets.TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID }}
          platform-client-secret: ${{ secrets.TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `workspace-name-prefix` | Yes | | Same prefix used in `preview-deploy` |
| `prune-expired` | No | `false` | Set to `true` to also delete this app's other preview workspaces whose `ttl` has passed. See [Pruning expired previews](#pruning-expired-previews). |
| `organization-id` | No | | Organization whose root is swept when `folder-id` is empty. Use the same value as `preview-deploy`. Defaults to `TAILOR_PLATFORM_ORGANIZATION_ID` env var. Only used with `prune-expired`. |
| `folder-id` | No | | Folder swept for expired previews. Use the same value as `preview-deploy`. Defaults to `TAILOR_PLATFORM_FOLDER_ID` env var. Takes precedence over `organization-id`. Only used with `prune-expired`. |
| `working-directory` | No | `.` | Working directory (for monorepo setups) |
| `package-manager` | No | | Package manager (`pnpm`, `npm`, `yarn`, or `bun`). Defaults to `npx`. |
| `platform-client-id` | Yes | | OAuth2 client ID for machine user |
| `platform-client-secret` | Yes | | OAuth2 client secret for machine user |
| `github-token` | Yes | | GitHub token with `pull-requests: write` for reading the PR comment and posting the cleanup comment |
| `sticky` | No | `false` | Set to `true` to update the newest comment for this workspace in place instead of hiding earlier comments and posting the cleanup comment. |

#### Pruning expired previews

A close-time cleanup that fails, is disabled, or never runs (a PR left open for a long time) leaves its preview workspace behind. Pass `ttl` to `preview-deploy` so each workspace records an expiry when it is created, and set `prune-expired: "true"` here so every PR close also deletes the expired ones:

```yaml
      - uses: tailor-platform/actions/preview-cleanup@v2
        with:
          workspace-name-prefix: my-app
          prune-expired: "true"
          folder-id: ${{ vars.TAILOR_PLATFORM_FOLDER_ID }}
          platform-client-id: ${{ secrets.TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID }}
          platform-client-secret: ${{ secrets.TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

- The sweep runs after the per-PR workspace is deleted and the PR comment is updated, and it runs even when that deletion failed.
- It only considers workspaces in the folder (or, without `folder-id`, directly under the organization) whose whole name is `{workspace-name-prefix}-pr-{number}`, so other apps' workspaces in the same location stay out of it. Use the same location as `preview-deploy`.
- A workspace with no recorded expiry (created without `ttl`) is never deleted by the sweep.
- The sweep runs `workspace prune` with `--limit 0`, so it deletes every expired match. With the CLI default of 20, a backlog of more than 20 would abort the sweep without deleting anything on every later PR close. The name and location filters above are what keep it narrow.
- With none of `folder-id`, `organization-id`, `TAILOR_PLATFORM_FOLDER_ID` or `TAILOR_PLATFORM_ORGANIZATION_ID`, the sweep is skipped with a warning and the rest of the cleanup is unaffected.
- If a PR sits idle past `ttl`, its workspace is swept while the PR is still open. The next push to that PR creates a fresh workspace under the same name and posts a comment with the new ID, which later runs use because they read the newest comment. Closing such a PR after the sweep is not an error: `preview-cleanup` reports that the workspace is already gone and still posts the cleanup comment.
- A workspace restored after it expired is deleted again by the next sweep unless its expiry is changed with `tailor workspace ttl set` or `ttl clear`.

---

### [`relevance`](relevance/action.yaml)

Decide whether the diff between two commits touches any path you care about, and resolve the true fork point (git merge-base) between them via the compare API's `merge_base_commit` — not `sha-base`'s moving tip, which would otherwise mix in unrelated changes made to the base branch after the two commits diverged. Useful for skipping expensive work on an irrelevant push/PR while still reusing a base-branch snapshot found at the correct fork point (pair with [`find-base-run`](#find-base-run)).

#### Usage

```yaml
jobs:
  check-relevance:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: tailor-platform/actions/relevance@v2
        id: relevance
        with:
          sha-base: ${{ github.event.pull_request.base.sha }}
          sha-head: ${{ github.event.pull_request.head.sha }}
          relevant-paths: |
            tailor.config.ts
            tailordb/
          # Or globs with `*`, `**`, and `!` exclusions
          path-patterns: |
            apps/*/backend/**
            !apps/*/backend/**/*.md
          github-token: ${{ secrets.GITHUB_TOKEN }}
    outputs:
      relevant: ${{ steps.relevance.outputs.relevant }}
      fork-sha: ${{ steps.relevance.outputs.fork-sha }}
```

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `sha-base` | Yes | | Base commit to diff from. Pass the all-zero SHA (`0000000000000000000000000000000000000000`, as GitHub does for a branch's first push) to always treat the diff as relevant. |
| `sha-head` | Yes | | Head commit to diff to |
| `relevant-paths` | No | | Newline-separated list of paths that make the diff relevant. A line ending in `/` matches as a prefix against changed file paths; anything else must match a changed file path exactly. Empty means no path in this input makes the diff relevant; a match in `path-patterns`, `sha-base` being the all-zero SHA, or the compare API's file list hitting its 300-entry cap (treated as possibly truncated) still sets `relevant=true`. |
| `path-patterns` | No | | Newline-separated glob patterns matched against the whole changed file path. `*` matches any characters except `/`, `**` matches any characters including `/` (a leading `**/` also matches at the repository root), and both match names starting with a dot. A leading `!` excludes paths an earlier line included; lines are checked in order and the last one matching a changed file decides it, so a later line can include a path again. Any other character matches literally, except `?+[]{}()\`, which are rejected because other glob tools give them different meanings. A `!` line needs at least one line without `!`. Leading and trailing whitespace on each line is ignored, as in `relevant-paths`. The diff is relevant when a changed file matches either this input or `relevant-paths`. |
| `github-token` | Yes | | GitHub token for the compare API call |

#### Outputs

| Name | Description |
|------|-------------|
| `relevant` | `"true"` or `"false"` |
| `fork-sha` | The true fork point (merge-base) between `sha-base` and `sha-head`. Empty when `sha-base` is the all-zero SHA (no prior commit to compare against, so there is no fork point to resolve). |

---

### [`find-base-run`](find-base-run/action.yaml)

Search a workflow's successful runs on a given branch, newest-first, for the most recent one at or before a given commit (the "fork point"). Useful for reusing a base-branch artifact at the correct point in history instead of the branch's moving tip, which would otherwise mix in changes made after the two commits diverged — pair with [`relevance`](#relevance), which resolves the fork point via the compare API's `merge_base_commit`.

Deliberately returns no match (rather than falling back to the latest run) when nothing at-or-before the fork point is found among the checked candidates — a later run could include changes merged into the branch after the fork point, which is the exact mismatch this action exists to avoid. Treat an empty `run-id` as "no usable base" and degrade accordingly (e.g. render everything as newly added), not as an error.

#### Usage

```yaml
jobs:
  find-base:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      actions: read
    steps:
      - uses: tailor-platform/actions/find-base-run@v2
        id: find
        with:
          workflow-file: schema-export.yaml
          base-ref: ${{ github.event.pull_request.base.ref }}
          fork-sha: ${{ steps.relevance.outputs.fork-sha }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
    outputs:
      run-id: ${{ steps.find.outputs.run-id }}
```

#### Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `workflow-file` | Yes | | Filename of the workflow whose run history to search (e.g. `schema-export.yaml`), not its display name |
| `base-ref` | Yes | | Branch to search runs on |
| `fork-sha` | Yes | | Commit to find a run at or before |
| `max-candidate-runs` | No | `1000` | Safety cap on how many candidate runs to check, on top of `retention-days`. Must be a positive integer. |
| `retention-days` | No | `90` | Only consider runs created within this many days. Set this to match whatever artifact retention period your runs use — a run outside that window has nothing left to download regardless of whether it matches. Must be a positive integer. |
| `github-token` | Yes | | GitHub token with `actions: read` permission |

#### Outputs

| Name | Description |
|------|-------------|
| `run-id` | ID of the matching run, or empty if none of the checked candidates are at or before `fork-sha`. |

---

## License

MIT
