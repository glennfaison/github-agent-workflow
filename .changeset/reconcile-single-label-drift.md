---
"github-agent-workflow": patch
---
`reconcile-github-issues` no longer rewrites an issue that carries one state label. It repaired such an issue whenever the newest trusted comment "clearly implied" another state, so one repository's issue flipped between `needs-info` and `ready-for-human` 25 times in 14 days, and `agent:pr-open` issues with an open PR were moved back to `ready-for-agent` (an Agent Brief stays the newest outcome comment after the PR opens). Now only an issue with two or more state labels is repaired, and a single label that disagrees with a comment is noted under Problems (`repo-state`). In a real conflict the open-PR rule comes first, as `issue-after-pr.md` already said, and the comment second. Three scenarios cover it.
