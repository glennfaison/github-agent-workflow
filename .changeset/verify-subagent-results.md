---
"github-agent-workflow": patch
---
The protocol's **Dispatching** now says what a group skill does with what a sub-agent hands back. The group runs the candidate query itself and gives a sub-agent only an item URL. A result counts only if it is one of the item skill's `returns` lines, so an announcement or an empty reply is not a dispatch: it does not count toward the batch, is retried once and then logged as `failed`. A state change is read back from the item before it is logged, and a sub-agent that writes a log entry despite `write_log=false` is noted under Problems. This follows three runs in one repository's log where a sub-agent only announced, invented a candidate list, or wrote its own log entry.
