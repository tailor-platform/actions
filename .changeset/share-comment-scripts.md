---
"tailor-platform-actions": patch
---

`plan`, `preview-comment`, `preview-cleanup` and `erd-schema-comment` now read the PR comment logic from the same checkout as the action instead of a separately pinned internal action. Their inputs, outputs and behavior are unchanged. A fix to the comment step now reaches them in the same release, without a second pull request to raise the internal pins.
