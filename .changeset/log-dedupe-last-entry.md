---
"github-agent-workflow": patch
---
A run no longer posts its log entry twice when it retries. `log_run` first reads the log issue's body and stops if its `Last entry` names this run and step (`isLastLogEntry`, `log-is-last`), which needs no comments and no paging. The no-shell instructions (`log.md` and `NO_SHELL_OPS.log_run`) now say the same, and say that `get_comments` returns one page at most 100 long, so a runner reads every page or the newest page first. Without that, once a log issue grew past a page the full `hasLogEntry` check could not see the run's earlier entry, and one repository's log held 44 extra copies in 14 days.
