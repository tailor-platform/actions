# Deploy

Deploy an application to an existing Tailor Platform workspace. See the [usage and inputs](../README.md#deploy) for setup and authentication.

## Outputs

| Name | Shape | Description |
|------|-------|-------------|
| `workspace-id` | String | The workspace ID passed to the action. |
| `app-urls` | JSON object string | All application base URLs in the workspace, keyed by application name, for example `{"core":"https://core.example.com","portal":"https://portal.example.com"}`. `{}` when there are no applications. |
| `console-urls` | JSON object string | Console URLs keyed by application name. `{}` when unavailable. |
| `result` | JSON string | The JSON that `tailor deploy --json` printed, exactly as the SDK printed it. Its structure depends on the SDK version. |
| `app-url` | String | **Deprecated**, will be removed in the next major version. Backend application URL (GraphQL endpoint), or an empty string if unavailable. |
| `frontend-urls` | JSON object string | **Deprecated**, will be removed in the next major version. Static website URLs keyed by site name, such as `{"web":"https://web.example.com","admin":"https://admin.example.com"}`. |

`app-urls` includes every application in the workspace after deployment, including existing applications, every application in the `apps` of a `defineWorkspace()` config, and all apps from comma-separated `TAILOR_CONFIG_PATH` configs. These are base URLs; append `/query` for a GraphQL endpoint. The lookup does not load a config file and fetches all pages. A failed application lookup emits a warning and returns `{}` without failing the deployment. Read one URL with `fromJSON(steps.deploy.outputs.app-urls)['core']`, replacing `deploy` with your deployment step ID and `core` with your application name.

After `tailor deploy` completes, the action runs `tailor staticwebsite list --json` to collect every static website in the workspace. This includes frontendPlugin sites after their builds and uploads complete, the sites of a `defineWorkspace()` config, and existing sites. Comma-separated `TAILOR_CONFIG_PATH` configs are deployed together as before; the URL lookup covers the whole workspace and does not depend on deploy hook outputs. With `@tailor-platform/sdk` older than 2.37.0, `tailor deploy` ignores `TAILOR_CONFIG_PATH`; set `TAILOR_PLATFORM_SDK_CONFIG_PATH` instead. From 2.37.0 on, `TAILOR_PLATFORM_SDK_CONFIG_PATH` prints a deprecation warning, and a later release stops reading it.

The output is `{}` when the workspace has no static websites. It also works with SDK versions without `deployedHooks`. A failed deploy, frontend build/upload, or website lookup fails the action.

Use `fromJSON(steps.deploy.outputs.frontend-urls)['web']` to read one site's URL. To pass the map to a later job, declare a job output; see the [preview example](../preview-deploy/README.md#use-a-frontend-url-in-a-later-job).

`console-urls` uses the same application lookup without another API call. Its base is `TAILOR_PLATFORM_CONSOLE_URL`, otherwise the origin of `TAILOR_PLATFORM_URL` with the first hostname label replaced by `console`, otherwise `https://console.tailor.tech`. Each URL points to `/workspaces/<id>/services/applications/<name>`, with path components URL-encoded. Generation failures emit a warning and return `{}` without failing the deployment.

`result` is the JSON object that `tailor deploy --json` printed, with fields such as `status`, `summary`, `workspaceId` and `applications`. The SDK defines its structure, not this action, and it depends on the SDK version: an older SDK returns fewer fields and a newer one can add some. Read only the fields that you need and allow for them to be missing. For example, `summary` holds the number of changes of each kind, so `fromJSON(steps.deploy.outputs.result).summary.update` is the number of resources that the deployment updated. If a deploy plugin writes to stdout, `result` holds that text as well and is no longer valid JSON; the step then prints a warning and still succeeds, because the deployment has already been applied.
