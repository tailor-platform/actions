---
"tailor-platform-actions": patch
---

Run the SDK's JSON dry-run only once. The `plan` action renders the PR comment, job summary, and destructive-change warning from the same report, so a change to the workspace between reads can no longer make the warning disagree with the details. The dry-run exit status and CLI diagnostics are preserved. The folded plan output, job log, and step summary are now rendered from that report as a flat resource list, so they no longer show the SDK text output's per-type headings or text-only sub-diffs such as application HTTP adapter changes. When the dry-run fails, the CLI's one-line JSON error is shown as `Error [CODE]: message` with its details and suggestion, and the `::error` annotation is emitted again.
