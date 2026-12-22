---
"tailor-platform-actions": minor
---

`plan` and `preview-comment` take `pr-artifact: true` to also publish their details to the pull request's Artifacts tab and link them from the comment; `preview-comment` does so only when `status` is `success`. `preview-comment`'s new `deploy-result` input adds the changes the deploy applied. The plan comment's warnings now include their messages.
