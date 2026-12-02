---
"tailor-platform-actions": patch
---

Keep deletion and replacement counts in the `plan` PR warning consistent with the original dry-run output. If the JSON dry run reports different counts, show the original counts without resource names. The plan job result is unchanged.
