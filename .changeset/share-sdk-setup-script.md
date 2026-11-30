---
"tailor-platform-actions": patch
---

`deploy`, `plan`, `preview-cleanup` and `preview-deploy` now read the SDK setup, and `deploy` and `preview-deploy` the deploy step, from the same checkout as the action instead of a separately pinned internal action. This change adds no inputs or outputs of its own. A fix to either step now reaches them in the same release, without a second pull request to raise the internal pins.
