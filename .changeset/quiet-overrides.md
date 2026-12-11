---
"tailor-platform-actions": minor
---

Add automatic rotating one-by-one trial pruning of range pnpm workspace overrides (including the one-sided ranges `pnpm audit --fix` writes) that leave the locked dependency graph unchanged.

Skip these trials when the initial audit reports blocking advisories and the fix leaves the workspace unchanged.
