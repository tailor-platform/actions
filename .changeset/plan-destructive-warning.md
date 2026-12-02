---
"tailor-platform-actions": minor
---

`plan` now warns in its PR comment, outside the folded plan output, when the plan deletes or replaces resources. The warning lists deletions and replacements separately, with their counts and up to 50 resource names each. When the names cannot be read, it shows the counts alone, and when the plan's summary line cannot be read either, it says that it could not tell. The job's result does not change. To read the names, `plan` runs `tailor deploy --dry-run --json` after a successful dry-run, only when a PR comment is posted and the dry-run's summary line does not rule out deletions and replacements.
