---
"tailor-platform-actions": minor
---

`deploy` and `preview-deploy` now publish a `result` output: the JSON that `tailor deploy --json` prints, with fields such as the OAuth2 client IDs of each application, the summary and status of the deployment and its warnings. The structure of the JSON depends on the SDK version, so read only the fields that you need and allow for them to be missing. To capture the JSON, the actions now run `tailor deploy --yes --json`: the progress and diagnostics of the SDK still appear in the step log, but the summary that it printed on stdout is no longer shown. When the deployment fails, the run is annotated with the exit code, because `--json` suppresses the annotation that the SDK adds on its own. The `app-url` and `frontend-urls` outputs are unchanged.
