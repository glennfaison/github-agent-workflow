#!/usr/bin/env node
/**
 * The one implementation of the workflow's date math, run ids, comment shapes and marker
 * parsing. Three kinds of caller use it:
 *
 *   - lib.sh runs the CLI below (`node helpers.mjs <command> ...`) for dates, run ids and the
 *     lease and failure comments, so the shell and this file cannot disagree about them.
 *   - A runner with no shell does not execute this file. It reads it as the reference for the same
 *     operations and does them with GitHub tools (search_issues, issue_read, add_issue_comment).
 *   - tests/ runs the parsing functions and lib.sh against the same fixtures.
 *
 * CLI:
 *   run-id [RUNNER]                       20261015T134700Z-grok
 *   utc-plus DURATION [FROM]              FROM (default: now) plus a duration, as UTC ISO-8601 (Z)
 *   utc-epoch TIMESTAMP                   Unix seconds
 *   lease-body STEP RUN EXPIRES [renew]   the lease comment
 *   own-lease STEP SELF (JSON lines on stdin)  id of SELF's own lease comment for STEP, or nothing
 *   failure-body STEP RUN REASON          the failure comment
 *   log-window DAYS                       DAYS as a whole number of days, or 14 if it is not one
 *   log-title                             title for a new run-log issue
 *   log-body STARTED ROTATES [AT STEP RUN]  body of a run-log issue
 *   log-current DAYS   (JSON on stdin)    number of the log issue to append to, or nothing
 *   log-stamp          (entry on stdin)   the entry with an `at:` time, and real line breaks
 *   log-has-entry FILE (JSON lines on stdin)  yes|no: is this run's entry already posted
 *   log-touch FILE DAYS (issue JSON on stdin) the log issue body with "Last entry" brought up to date
 *   log-meta           (issue JSON on stdin)  started, rotates_after and last_entry, one per line
 *   log-read CUTOFF    (issue JSON on stdin)  the entries newer than CUTOFF, idle ones left out
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** @typedef {'Exploring'|'Triaging'|'Implementing'|'Shepherding'|'Reviewing'} Step */
export const STEPS = ['Exploring', 'Triaging', 'Implementing', 'Shepherding', 'Reviewing'];

/** Step names that older runs wrote into markers. A failure under the old name still counts. */
export const LEGACY_STEP_NAMES = { Triaging: 'Grooming' };

/** Comment authors whose markers count, whatever else is true. */
export const TRUSTED_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];

// ---- run ids and dates --------------------------------------------------------------------

/**
 * Deterministic RUN_ID: UTC YYYYMMDDTHHMMSSZ, "-", then the runner name made safe.
 * Example: 20261015T134700Z-grok
 * @param {string} [runner='unknown']
 * @param {Date} [now=new Date()]
 */
export function makeRunId(runner = 'unknown', now = new Date()) {
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
  const safe = String(runner).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
  return `${stamp}-${safe}`;
}

const LONG_UNITS = /^(\d+)\s*(second|minute|hour|day|week|month|year)s?$/i;
const SHORT_UNITS = /^(\d+)\s*([smhdw])$/i;
const SHORT_NAMES = { s: 'second', m: 'minute', h: 'hour', d: 'day', w: 'week' };
const ISO = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i;

/**
 * Parse a duration into [{ n, unit }]. Accepted, each optionally signed with + or -:
 *   "1 hour", "3 hours", "14 days"    long form
 *   "1h", "30m", "2d", "1w", "45s"    short form (m is minutes)
 *   "PT1H", "P1D", "PT30M", "P2W"     ISO 8601
 * @param {string} raw
 * @returns {{ sign: 1|-1, parts: { n: number, unit: string }[] }}
 */
export function parseDuration(raw) {
  let expr = String(raw).trim();
  let sign = 1;
  if (expr.startsWith('+')) expr = expr.slice(1).trim();
  else if (expr.startsWith('-')) { sign = -1; expr = expr.slice(1).trim(); }

  let m = expr.match(LONG_UNITS);
  if (m) return { sign, parts: [{ n: parseInt(m[1], 10), unit: m[2].toLowerCase() }] };
  m = expr.match(SHORT_UNITS);
  if (m) return { sign, parts: [{ n: parseInt(m[1], 10), unit: SHORT_NAMES[m[2].toLowerCase()] }] };
  m = expr.match(ISO);
  if (m && m.slice(1).some(Boolean)) {
    const names = ['year', 'month', 'week', 'day', 'hour', 'minute', 'second'];
    const parts = names.map((unit, i) => ({ n: m[i + 1] ? parseInt(m[i + 1], 10) : 0, unit })).filter((p) => p.n);
    return { sign, parts };
  }
  throw new Error(`unsupported duration: ${raw}`);
}

/**
 * Add a signed duration to `now` and return UTC ISO-8601 ending in Z.
 * @param {string} duration
 * @param {Date} [now=new Date()]
 */
export function utcPlus(duration, now = new Date()) {
  const out = new Date(now.getTime());
  const { sign, parts } = parseDuration(duration);
  for (const { n, unit } of parts) {
    const v = n * sign;
    switch (unit) {
      case 'second': out.setUTCSeconds(out.getUTCSeconds() + v); break;
      case 'minute': out.setUTCMinutes(out.getUTCMinutes() + v); break;
      case 'hour': out.setUTCHours(out.getUTCHours() + v); break;
      case 'day': out.setUTCDate(out.getUTCDate() + v); break;
      case 'week': out.setUTCDate(out.getUTCDate() + v * 7); break;
      case 'month': out.setUTCMonth(out.getUTCMonth() + v); break;
      case 'year': out.setUTCFullYear(out.getUTCFullYear() + v); break;
    }
  }
  return out.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Unix epoch seconds for an ISO / RFC 3339 timestamp. A timestamp with no zone is read as UTC. */
export function utcEpoch(iso) {
  const s = String(iso).trim();
  const d = new Date(/Z$|[+-]\d{2}:\d{2}$/.test(s) ? s : `${s}Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`bad timestamp: ${iso}`);
  return Math.floor(d.getTime() / 1000);
}

// ---- comment shapes -----------------------------------------------------------------------

/**
 * The lease comment. `kind` is "claim" or "renew". A step keeps one lease comment per item: a later
 * claim or renewal edits it (see ownLeaseComment) instead of posting another.
 */
export function leaseComment(step, runId, expiresIso, kind = 'claim') {
  const marker = `<!-- agent:lease step=${step} run=${runId} expires=${expiresIso} -->`;
  const verb = kind === 'renew' ? 'Lease renewed by' : 'Claimed by';
  return { body: `${verb} ${step} run ${runId} until ${expiresIso}.\n${marker}`, marker };
}

/** The failure comment. A run that fails on a claimed item posts one before it releases. */
export function failureComment(step, runId, reason) {
  const marker = `<!-- agent:failure step=${step} run=${runId} -->`;
  return { body: `${step} run ${runId} failed: ${reason}\n${marker}`, marker };
}

/**
 * Header and prose skeleton of a run-log comment (see references/log.md).
 * `at` is when the run wrote the entry. Every non-idle entry carries **Problems** (the run's
 * difficulties) and **Things to improve**, each `none` when empty, so difficulties live in the
 * log and never in a separate issue. An idle entry ("nothing eligible", nothing else to say)
 * stays one line.
 */
export function formatLogComment({
  step, runId, runner, outcome, problemsCount = 0, items = '', problems = '', improve = '',
  automation = '', deferred = '', at = new Date(),
}) {
  const stamp = toIso(at);
  const yaml = [
    '```yaml',
    `step: ${step}`,
    `run: ${runId}`,
    `runner: ${runner}`,
    `at: ${stamp}`,
    `outcome: ${JSON.stringify(outcome)}`,
    `problems_count: ${problemsCount}`,
    '```',
  ].join('\n');
  const better = [improve, automation].filter(Boolean).join('\n');
  const idle = /^nothing eligible\b/i.test(String(outcome).trim()) && !items && !problems && !better && !deferred;
  const lines = [yaml, `**Step:** ${step}  **Run:** ${runId}  **Runner:** ${runner}`, `**Outcome:** ${outcome}`];
  if (items) lines.push(`**Items:** ${items}`);
  if (!idle) {
    lines.push(`**Problems:** ${problems || 'none'}`);
    lines.push(`**Things to improve:** ${better || 'none'}`);
  }
  if (deferred) lines.push('**Deferred candidates:**', deferred);
  return lines.join('\n');
}

/** Title for a new agent:log issue: the day its window starts. */
export function logIssueTitle(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `Agent log ${now.getUTCFullYear()}-${p(now.getUTCMonth() + 1)}-${p(now.getUTCDate())}`;
}

// ---- the run-log issue ----------------------------------------------------------------------
// One issue is appended to until its window ends, then the next run starts a new one. The issue
// body says when the window started and ends and when the last entry was written, so a reader
// can tell how fresh the log is without opening a comment.

export const DEFAULT_LOG_WINDOW_DAYS = 14;

/** A window length in whole days. Anything that is not a positive whole number is the default. */
export function logWindowDays(raw) {
  const s = String(raw ?? '').trim();
  const n = /^\d+$/.test(s) ? Number.parseInt(s, 10) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_LOG_WINDOW_DAYS;
}

/** Any Date or ISO string as UTC ISO-8601 ending in Z, without milliseconds. */
export function toIso(when = new Date()) {
  const d = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(d.getTime())) throw new Error(`bad timestamp: ${when}`);
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Body of a run-log issue. `lastEntry` is `{ at, step, runId }` once an entry has been written.
 * @param {{ startedIso: string, rotatesIso: string, lastEntry?: { at: string, step: string, runId: string } | null }} p
 */
export function logIssueBody({ startedIso, rotatesIso, lastEntry = null }) {
  const last = lastEntry ? `${lastEntry.at} (${lastEntry.step}, run ${lastEntry.runId})` : 'none yet';
  return [
    'Append-only run log: one comment per run, newest last. Excluded from every workflow step.',
    '',
    `- **Started:** ${startedIso}`,
    `- **Rotates after:** ${rotatesIso}`,
    `- **Last entry:** ${last}`,
    '',
    'Each entry says what the run did (**Outcome**, **Items**), what made it hard (**Problems**) and what should change (**Things to improve**). Difficulties are logged here, never in a separate issue.',
  ].join('\n');
}

/** Read the three fields back out of a log issue body. Each is an ISO time or null. */
export function parseLogIssueBody(body) {
  const field = (name) => {
    const v = String(body ?? '').match(new RegExp(`\\*\\*${name}:\\*\\*\\s*(\\d{4}-\\d{2}-\\d{2}T[0-9:.]+Z)`))?.[1];
    return v && !Number.isNaN(Date.parse(v)) ? v : null;
  };
  return { started: field('Started'), rotatesAfter: field('Rotates after'), lastEntry: field('Last entry') };
}

/**
 * Which open agent:log issue the next entry belongs to: the lowest-numbered one whose window is
 * still open, or null when a new one is due. A window ends at the issue's own "Rotates after"
 * time; an older issue without one ends `windowDays` after it was created. If two runs raced and
 * made two, the lowest number wins, so every later run agrees.
 * @param {{ number: number, createdAt: string, body?: string }[]} issues
 */
export function currentLogIssue(issues, windowDays = DEFAULT_LOG_WINDOW_DAYS, now = new Date()) {
  const days = logWindowDays(windowDays);
  const open = [];
  for (const i of issues ?? []) {
    const ends = parseLogIssueBody(i.body).rotatesAfter ?? utcPlus(`${days} days`, new Date(i.createdAt));
    if (Date.parse(ends) > now.getTime()) open.push(i.number);
  }
  return open.length ? Math.min(...open) : null;
}

/** `{ step, run }` of a log entry, read from its YAML header, else from the prose line. */
export function logEntryKey(body) {
  const t = String(body ?? '');
  const pick = (yamlKey, prose) => (t.match(new RegExp(`^${yamlKey}:\\s*(\\S+)`, 'm'))?.[1]
    ?? t.match(new RegExp(`\\*\\*${prose}:\\*\\*\\s*(\\S+)`))?.[1] ?? '');
  return { step: pick('step', 'Step'), run: pick('run', 'Run') };
}

/** The time an entry says it was written, or null. */
export function logEntryAt(body) {
  const t = String(body ?? '');
  return t.match(/^at:\s*(\S+)/m)?.[1] ?? t.match(/\*\*At:\*\*\s*(\S+)/)?.[1] ?? null;
}

/** Whether a run has already written its entry for a step: one entry per run and step. */
export function hasLogEntry(commentBodies, entryBody) {
  const key = logEntryKey(entryBody);
  if (!key.step || !key.run) return false;
  return commentBodies.some((b) => {
    const k = logEntryKey(b);
    return k.step === key.step && k.run === key.run;
  });
}

/**
 * Whether an entry is a retry of the one the log issue's body names as its `Last entry`. The body
 * is rewritten after every entry, so this needs no comments and no paging: a retry is nearly
 * always of the last entry. A body with no `Last entry` step and run (a legacy or empty one) says
 * no, and `hasLogEntry` over all the comments stays the full check.
 */
export function isLastLogEntry(issueBody, entryBody) {
  const key = logEntryKey(entryBody);
  if (!key.step || !key.run) return false;
  const m = String(issueBody ?? '').match(/\*\*Last entry:\*\*\s*\S+\s*\((\S+), run (\S+?)\)/);
  return !!m && m[1] === key.step && m[2] === key.run;
}

/**
 * Make an entry safe to post: real line breaks where a runner wrote the two characters `\\n`
 * (every line of the entry ran together that way once), and an `at:` time if it has none.
 */
export function stampLogEntry(body, now = new Date()) {
  let text = String(body ?? '');
  if (!text.includes('\n') && text.includes('\\n')) text = text.replace(/\\n/g, '\n');
  text = text.replace(/^\s+/, '');
  if (logEntryAt(text)) return text;
  const at = toIso(now);
  const fence = text.match(/^```ya?ml\n([\s\S]*?)\n```/);
  if (!fence) return `**At:** ${at}\n${text}`;
  const yaml = fence[1].split('\n');
  const after = yaml.findIndex((l) => /^runner:/.test(l));
  yaml.splice(after === -1 ? yaml.length : after + 1, 0, `at: ${at}`);
  return text.replace(fence[0], `\`\`\`yaml\n${yaml.join('\n')}\n\`\`\``);
}

/**
 * The log issue's body after an entry was added: "Last entry" now names that entry. An issue
 * written before the body carried dates is filled in from its creation time.
 * @param {{ body?: string, createdAt: string }} issue
 */
export function touchLogIssueBody(issue, entryBody, windowDays = DEFAULT_LOG_WINDOW_DAYS) {
  const meta = parseLogIssueBody(issue.body);
  const startedIso = meta.started ?? toIso(issue.createdAt);
  const rotatesIso = meta.rotatesAfter ?? utcPlus(`${logWindowDays(windowDays)} days`, new Date(startedIso));
  const key = logEntryKey(entryBody);
  const at = logEntryAt(entryBody) ?? toIso(new Date());
  return logIssueBody({ startedIso, rotatesIso, lastEntry: { at, step: key.step || 'unknown', runId: key.run || 'unknown' } });
}

/**
 * An entry that only says "nothing eligible": no items, no problems, nothing to improve.
 * `Problems: none` and `Things to improve: none` count as empty.
 */
export function isIdleEntry(body) {
  const t = String(body ?? '');
  const outcome = t.match(/\*\*Outcome:\*\*\s*([^\n]*)/)?.[1] ?? t.match(/^outcome:\s*"?([^"\n]*)/m)?.[1] ?? '';
  if (!/^nothing eligible\b/i.test(outcome.trim())) return false;
  const filled = (label) => {
    const m = t.match(new RegExp(`\\*\\*${label}:\\*\\*([\\s\\S]*?)(?=\\n\\*\\*[A-Z]|$)`));
    return !!m && !/^(none\.?)?$/i.test(m[1].trim());
  };
  const count = Number(t.match(/^problems_count:\s*(\d+)/m)?.[1] ?? 0);
  return count === 0 && !filled('Problems') && !filled('Things to improve') && !filled('Automation suggestions');
}

/** The comments newer than `cutoffIso`, oldest first, with idle entries left out. */
export function readableLogEntries(comments, cutoffIso) {
  return (comments ?? [])
    .filter((c) => String(c.createdAt ?? '') > cutoffIso && !isIdleEntry(c.body))
    .map((c) => c.body);
}

// ---- trust --------------------------------------------------------------------------------

/**
 * Whether a comment, issue or PR body may be believed when it carries a marker.
 * Trusted: the repository's OWNER, MEMBER or COLLABORATOR accounts, the account the agent runs
 * as, and any login listed in `trustedAuthors`. Anyone else can post a comment on a public issue,
 * so a marker from them is ignored, never counted.
 *
 * Accepts the REST shape ({ author_association, user: { login } }) and the `gh --json` shape
 * ({ authorAssociation, author: { login } }).
 *
 * @param {object} c
 * @param {{ selfLogin?: string, trustedAuthors?: string[] }} [trust]
 */
export function isTrusted(c, { selfLogin = '', trustedAuthors = [] } = {}) {
  const assoc = c?.author_association ?? c?.authorAssociation ?? '';
  const login = c?.user?.login ?? c?.author?.login ?? '';
  if (TRUSTED_ASSOCIATIONS.includes(assoc)) return true;
  return login !== '' && [selfLogin, ...trustedAuthors].filter(Boolean).includes(login);
}

// ---- splitting an issue that is too large (references/split.md) ---------------------------

/** How many ancestors an issue may have before `depthOf` gives up. GitHub itself stops well below this. */
export const MAX_ANCESTORS = 20;

/**
 * The comment that records a split. `children` are the sub-issue numbers. The marker is the last line,
 * and it is the point at which the split is complete.
 */
export function splitComment(children) {
  const list = children.map((n) => `#${n}`).join(', ');
  const marker = `<!-- agent:split children=${children.join(',')} -->`;
  return { body: `Split into ${list} because this issue is too large for one PR. Each is triaged on its own, and this issue closes when they do.\n${marker}`, marker };
}

/**
 * The sub-issue numbers the newest `agent:split` marker names, or null when the issue is not split. `markers`
 * is what `markersOf` returns, so a marker from an untrusted account is never in it.
 */
export function splitChildren(markers) {
  const m = markers.filter((x) => x.includes('agent:split ')).pop();
  if (m === undefined) return null;
  return (m.match(/children=([0-9,]*)/)?.[1] ?? '').split(',').filter(Boolean).map(Number);
}

/**
 * How many ancestors issue `n` has, given what was read: `parents` maps an issue number to its parent's number,
 * or to null when it has none. A number that was not read (no key) is an error, because an unread parent would
 * look like no parent and let an issue split below the limit. So is a cycle, or more than MAX_ANCESTORS.
 */
export function depthOf(n, parents) {
  const has = (k) => Object.prototype.hasOwnProperty.call(parents, k);
  const seen = new Set([Number(n)]);
  let cur = Number(n);
  let depth = 0;
  for (;;) {
    if (!has(cur)) throw new Error(`the parent of #${cur} was not read`);
    const p = parents[cur];
    if (p === null || p === undefined) return depth;
    if (seen.has(Number(p))) throw new Error(`#${p} is its own ancestor`);
    seen.add(Number(p));
    cur = Number(p);
    depth += 1;
    if (depth > MAX_ANCESTORS) throw new Error(`more than ${MAX_ANCESTORS} ancestors`);
  }
}

/**
 * True when an issue at `depth` may be split under `maxDepth`: it must have fewer ancestors than the limit, so a
 * sub-issue is one level deeper than its parent and the recursion ends at the limit. `maxDepth` 0 turns splitting off.
 * A depth that could not be read (anything but a whole number) never splits.
 */
export function canSplit(depth, maxDepth) {
  const d = typeof depth === 'string' && depth.trim() !== '' ? Number(depth) : depth;
  const m = typeof maxDepth === 'string' && maxDepth.trim() !== '' ? Number(maxDepth) : maxDepth;
  return Number.isInteger(d) && Number.isInteger(m) && d >= 0 && m >= 0 && d < m;
}

// ---- reading markers ----------------------------------------------------------------------

/** Every agent marker from trusted comments, in order, as the exact `<!-- agent:... -->` text. */
export function markersOf(comments, trust) {
  const out = [];
  for (const c of comments) {
    if (!isTrusted(c, trust)) continue;
    out.push(...(String(c.body ?? '').match(/<!-- agent:[^>]*-->/g) ?? []));
  }
  return out;
}

/**
 * The newest trusted lease on an item: its expiry and whether it is still live. Null if none.
 *
 * "Newest" is the lease written last. A step edits its own lease comment in place when it claims or
 * renews again, so the position of a comment in the thread no longer says which lease is newest:
 * its last write (`updated_at`, else `created_at`) does. Comments with neither, such as the shared
 * fixtures, fall back to thread order. The edit time only orders leases. The expiry is always the
 * `expires=` in the marker, never a timestamp of the comment.
 */
export function leaseState(comments, trust, now = new Date()) {
  let last = null;
  let lastAt = '';
  for (const c of comments) {
    if (!isTrusted(c, trust)) continue;
    const m = String(c.body ?? '').match(/<!-- agent:lease [^>]*expires=([0-9TZ:-]+)/);
    if (!m) continue;
    const at = String(c.updated_at ?? c.created_at ?? '');
    if (at >= lastAt) { last = m[1]; lastAt = at; }
  }
  if (!last) return null;
  return { expires: last, live: Math.floor(now.getTime() / 1000) < utcEpoch(last) };
}

/**
 * The id of the lease comment that `selfLogin` itself wrote for `step` on an item, or null. `claim`
 * and `renew` edit it instead of posting another. Only the agent's own login counts: a comment from
 * anyone else, trusted or not, cannot be edited and is never touched. If several exist (older runs
 * posted one per claim), the last one is edited. Each entry is `{id, body, login}`.
 */
export function ownLeaseComment(comments, selfLogin, step) {
  if (!selfLogin) return null;
  const needle = `<!-- agent:lease step=${step} `;
  let id = null;
  for (const c of comments) {
    if ((c?.login ?? c?.user?.login) !== selfLogin) continue;
    if (String(c.body ?? '').includes(needle)) id = c.id ?? id;
  }
  return id;
}

/** Review handoffs since the last hand-off to a human. A person who takes a PR over starts it afresh. */
export function reviewRounds(markers) {
  let c = 0;
  for (const m of markers) {
    if (m.includes('agent:human-merge')) c = 0;
    if (m.includes('agent:handoff kind=review')) c += 1;
  }
  return c;
}

/** Fix attempts since the last handoff of any kind, or the last hand-off to a human. */
export function shepherdAttempts(markers) {
  let c = 0;
  for (const m of markers) {
    if (m.includes('agent:handoff') || m.includes('agent:human-merge')) c = 0;
    if (m.includes('agent:attempt step=shepherding')) c += 1;
  }
  return c;
}

/** Failed runs of `step` since the last escalation or hand-off to a human. Failures under a step's old name count too. */
export function failures(markers, step) {
  const names = [step, LEGACY_STEP_NAMES[step]].filter(Boolean);
  let c = 0;
  for (const m of markers) {
    if (m.includes('agent:escalate') || m.includes('agent:human-merge')) c = 0;
    if (names.some((n) => m.includes(`agent:failure step=${n} `))) c += 1;
  }
  return c;
}

/** Review findings still open on a PR. */
export function openFindings(markers) {
  let open = 0;
  for (const m of markers) {
    if (m.includes('agent:handoff kind=review')) open = Number(m.match(/open=(\d+)/)?.[1] ?? 1);
    if (m.includes('agent:handoff kind=ready')) open = 0;
    if (m.includes('agent:attempt step=shepherding')) open = 0;
  }
  return open;
}

/** The head SHA the newest `kind=ready` handoff recorded, or ''. */
export function readySha(markers) {
  const ready = markers.filter((m) => m.includes('agent:handoff kind=ready'));
  return ready.length ? (ready[ready.length - 1].match(/sha=([0-9a-f]*)/g)?.pop()?.slice(4) ?? '') : '';
}

/**
 * Which other PR holds the merge lane, or null. The lane is the one place a PR waits to be merged:
 * with a base branch that must be up to date before a merge, two ready PRs cannot both merge, so
 * Shepherding hands off one at a time. A PR holds the lane while it is open, labelled
 * `agent:ready-for-review`, not a draft, not `agent:stuck` or `agent:human-merge`, and its newest trusted `kind=ready`
 * handoff is younger than `ttl`. The TTL means a holder nobody reviews cannot block the rest forever.
 * @param {{ number: number, readyAt: string }[]} candidates open PRs already filtered to the label,
 *   each with the time of its newest trusted ready handoff ('' if none)
 * @param {number|string} self the PR asking, never its own holder
 * @param {string} ttl a duration, e.g. "2 hours"
 * @param {Date} [now]
 * @returns {number|null} the holder with the oldest handoff
 */
export function laneHolder(candidates, self, ttl, now = new Date()) {
  const cutoff = utcEpoch(utcPlus(ttl.replace(/^[+-]?/, '-'), now));
  let best = null;
  for (const c of candidates) {
    if (String(c.number) === String(self) || !c.readyAt) continue;
    const at = utcEpoch(c.readyAt);
    if (at <= cutoff) continue;
    if (!best || at < best.at) best = { number: Number(c.number), at };
  }
  return best ? best.number : null;
}

/**
 * One gitignore-style path pattern as a RegExp over a repository-relative path, or null for a line
 * that is not a pattern (blank, a comment, a negation). A subset of gitignore and CODEOWNERS
 * matching: `*` (not across `/`), `**`, `?`, a leading `/` (anchor at the root), and a trailing `/`
 * (a directory and everything below it). A pattern with no `/` other than a trailing one matches at
 * any depth. A final segment with no wildcard also matches a directory of that name and what is below
 * it; one with a wildcard matches only what it names, so `docs/*` is the files directly in `docs`.
 * There are no character classes and no escapes.
 */
export function pathPatternToRegExp(raw) {
  let p = String(raw).trim();
  if (!p || p.startsWith('#') || p.startsWith('!')) return null;
  const dirOnly = p.endsWith('/');
  if (dirOnly) p = p.slice(0, -1);
  const anchored = p.includes('/');
  p = p.replace(/^\//, '');
  if (!p) return null;
  let re = '';
  for (let i = 0; i < p.length; i += 1) {
    const ch = p[i];
    if (ch === '*' && p[i + 1] === '*') {
      if ((i === 0 || p[i - 1] === '/') && p[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const wildcardLast = /[*?]/.test(p.split('/').pop());
  const tail = dirOnly ? '/.*' : wildcardLast ? '' : '(?:/.*)?';
  return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${re}${tail}$`);
}

/** Split a `human_merge_paths` value, which is comma or newline separated. */
export const splitPatterns = (s) => String(s ?? '').split(/[\n,]/).map((x) => x.trim()).filter(Boolean);

/**
 * The files that match any of the patterns. Throws on a pattern it cannot read, because a pattern
 * that silently matches nothing would let a protected file through.
 * @param {string} patterns
 * @param {string[]} files repository-relative paths, including the old name of a renamed file
 */
export function protectedFiles(patterns, files) {
  const res = splitPatterns(patterns).map((raw) => {
    const re = pathPatternToRegExp(raw);
    if (!re) throw new Error(`unsupported path pattern: ${raw}`);
    return re;
  });
  return files.filter((f) => res.some((r) => r.test(f)));
}

/** The rules of a CODEOWNERS file, in order. Blank and comment lines are skipped. */
export function parseCodeowners(text) {
  const rules = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const t = line.replace(/(^|\s)#.*$/, '').trim();
    if (!t) continue;
    const [pattern, ...owners] = t.split(/\s+/);
    const re = pathPatternToRegExp(pattern);
    if (re) rules.push({ re, owners });
  }
  return rules;
}

/**
 * The owners of a set of files: for each file the last matching rule wins, and a rule with no owners
 * leaves the file unowned. Owners are as written (`@user`, `@org/team`, an email), without repeats.
 * @param {string} text the CODEOWNERS file, as read from the PR's base branch
 * @param {string[]} files
 */
export function codeownersFor(text, files) {
  const rules = parseCodeowners(text);
  const owners = [];
  for (const f of files) {
    let hit = null;
    for (const r of rules) if (r.re.test(f)) hit = r;
    for (const o of hit?.owners ?? []) if (!owners.includes(o)) owners.push(o);
  }
  return owners;
}

/**
 * Branch names the package accepts for agent work. Must match the heuristic in
 * `prs_for_issue` (`^[a-z]+/<issueNumber>-…`) so a PR can be linked back to its
 * issue by branch name. Type is lowercase letters only (feature, bugfix, …);
 * the rest is a kebab-case slug.
 *
 * Example: feature/24-refuse-noncompliant-branch-names
 */
export function branchNamePattern(issueNumber) {
  const n = String(issueNumber).replace(/\D/g, '');
  if (!n) throw new Error('branchNamePattern: issue number required');
  return new RegExp(`^[a-z]+/${n}-[a-z0-9]+(?:-[a-z0-9]+)*$`);
}

/** True when `name` is a compliant branch for issue `issueNumber`. */
export function isCompliantBranchName(name, issueNumber) {
  try {
    return branchNamePattern(issueNumber).test(String(name ?? ''));
  } catch {
    return false;
  }
}

/**
 * Client guidance: the files in a repository that tell agents how to behave there. The workflow reads
 * them from the default branch, never from a PR branch (see references/client-guidance.md).
 * `extra` is the `repo_guidance` input: space-separated paths that are always included.
 */
const GUIDANCE_PATTERNS = [
  /^(?:.+\/)?(?:AGENTS|CLAUDE|GEMINI)\.md$/i,
  /^(?:\.github\/|docs\/)?CONTRIBUTING(?:\.md|\.rst|\.txt)?$/i,
  /^\.github\/copilot-instructions\.md$/,
  /^\.github\/instructions\/.+\.md$/,
  /^\.github\/(?:agents|prompts)\/.+\.md$/,
  /^\.cursor\/rules\/.+/,
  /^\.(?:cursorrules|windsurfrules|clinerules)$/,
  /^\.claude\/rules\/.+\.md$/,
  /^\.agents\/.+\.md$/,
  /^(?:\.github\/|docs\/)?PULL_REQUEST_TEMPLATE(?:\.md|\/.+)$/i,
  /^\.github\/ISSUE_TEMPLATE\/.+/,
];

export function isGuidancePath(path, extra = '') {
  const p = String(path ?? '');
  if (!p || /(^|\/)(?:node_modules|vendor)\//.test(p)) return false;
  const extras = String(extra ?? '').split(/\s+/).filter(Boolean);
  return extras.includes(p) || GUIDANCE_PATTERNS.some((re) => re.test(p));
}

/** The guidance files among `paths` (one repository path per entry), sorted and unique. */
export function guidanceFiles(paths, extra = '') {
  return [...new Set((paths ?? []).filter((p) => isGuidancePath(p, extra)))].sort();
}

/**
 * No-shell checklist: what each lib.sh helper does, in terms of GitHub tools. Every comment you read
 * goes through isTrusted first.
 */
export const NO_SHELL_OPS = {
  makeRunId: 'RUN_ID = makeRunId(runner).',
  log_issue: 'list_issues (not search_issues: search is a slow, approximate index and will not show an issue made a minute ago) with labels ["agent:log"], state OPEN, orderBy CREATED_AT, direction ASC. currentLogIssue picks the one to append to. None: issue_write create with logIssueTitle, label agent:log and logIssueBody. Then list again: if a lower-numbered one now exists, close yours as not_planned (duplicate_of it) and use that.',
  log_run: 'issue_read get the log issue and stop if isLastLogEntry says its body names this run and step as the Last entry. Otherwise issue_read get_comments and stop if hasLogEntry says this run and step are already there. get_comments returns one page (perPage at most 100): read every page, or the newest page first, because entries are appended newest-last. A log issue has far more comments than one page, and an entry whose earlier copy is on a page nobody read gets posted twice. Otherwise add_issue_comment with stampLogEntry(formatLogComment(...)), then issue_write update on the log issue with touchLogIssueBody as the new body. Real line breaks, never the two characters backslash-n. There is no separate difficulty issue.',
  read_logs: 'list_issues for agent:log (state all, newest first), read each one\'s comments newer than the lookback, skip readableLogEntries-idle ones (nothing eligible, Problems none).',
  claim: 'Add the lease label, then write leaseComment(..., "claim"): if ownLeaseComment finds this account\'s lease comment for the step on the item, edit it in place, otherwise (or if your tools cannot edit a comment, or the edit fails) add_issue_comment. Do nothing when lease_held is true.',
  renew: 'Same as claim, with leaseComment(..., "renew"): edit this account\'s lease comment for the step if there is one, else add_issue_comment.',
  release: 'Remove the lease label. Do nothing when lease_held is true.',
  client_guidance_files: 'get_file_contents on the repository root and on .github, docs, .cursor/rules, .claude/rules, .agents and .github/ISSUE_TEMPLATE, on the DEFAULT branch (no ref, never a PR branch). Keep what guidanceFiles accepts, then read each one in full.',
  item_labels: 'issue_read get on the item for its label names, then get_label for each: its description is guidance too (references/client-guidance.md).',
  clear_stale_lease: 'If leaseState is not live, remove agent:triage and agent:in-progress labels. This writes: reconcile-github-issues calls it, and eligibility checks never do.',
  lease_live: 'leaseState on the issue comments; skip the item if live.',
  fail_item: 'add_issue_comment with failureComment.',
  markers: 'markersOf on the comments.',
  changed_files: 'list_pull_request_files for the PR, paginated: each filename, and the previous_filename of a renamed file.',
  protected_files: 'changed_files, then protectedFiles(human_merge_paths, files). Empty when human_merge_paths is empty. If the file list cannot be read, or a pattern is unsupported, it is an error: fail_item and never merge.',
  codeowners_for: 'Read CODEOWNERS from the PR base branch (.github/CODEOWNERS, then CODEOWNERS, then docs/CODEOWNERS; never the PR head), then codeownersFor(text, changed_files). No file means no owners.',
  parent_of: 'The parent field of issue_read get on the issue, when your tools return it. A 404 or no parent means none. If your tools cannot read the parent, the depth cannot be read, and the issue is not split.',
  children_of: 'issue_read get_sub_issues for the issue, paginated: each number. It lists the sub-issues from GitHub\'s own links and never from text in a body.',
  depth_of: 'parent_of on the issue, then on each parent in turn, until one has none. depthOf(n, parents) counts them and throws on an unread parent or a cycle. A failure means the depth cannot be read, and canSplit(depth, max_depth) is false for it.',
  link_sub_issue: 'sub_issue_write method add on the parent with the sub-issue\'s id (its numeric id, not its number). If X is already a sub-issue of N that is success. If the call fails the split is not recorded.',
  lane_holder: 'list_pull_requests (state open) filtered to the label agent:ready-for-review, no draft, no agent:stuck or agent:human-merge. For each, the created_at of its newest trusted comment holding a kind=ready handoff. laneHolder(candidates, N, ready_lane_ttl) gives the other PR that holds the merge lane, or null.',
};

// ---- CLI ----------------------------------------------------------------------------------

const stdin = () => readFileSync(0, 'utf8');

function cli(argv) {
  const [cmd, ...a] = argv;
  switch (cmd) {
    case 'run-id': return makeRunId(a[0] || 'unknown');
    case 'utc-plus': return utcPlus(a[0] ?? '', a[1] ? new Date(a[1]) : undefined);
    case 'utc-epoch': return String(utcEpoch(a[0] ?? ''));
    case 'guidance-files': return guidanceFiles(stdin().split('\n').map((l) => l.trim()), a[0] ?? '').join('\n');
    case 'lane-holder': return String(laneHolder(JSON.parse(stdin() || '[]'), a[0], a[1] ?? '2 hours') ?? '');
    case 'protected-files': return protectedFiles(a[0] ?? '', JSON.parse(stdin() || '[]')).join('\n');
    case 'codeowners': {
      const j = JSON.parse(stdin() || '{}');
      return codeownersFor(j.text, j.files ?? []).join('\n');
    }
    case 'lease-body': return leaseComment(a[0], a[1], a[2], a[3] === 'renew' ? 'renew' : 'claim').body;
    case 'own-lease': {
      const comments = stdin().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      return String(ownLeaseComment(comments, a[1] ?? '', a[0] ?? '') ?? '');
    }
    case 'failure-body': return failureComment(a[0], a[1], a[2] ?? '').body;
    case 'log-window': return String(logWindowDays(a[0]));
    case 'log-title': return logIssueTitle();
    case 'log-body': return logIssueBody({
      startedIso: a[0], rotatesIso: a[1], lastEntry: a[2] ? { at: a[2], step: a[3] ?? 'unknown', runId: a[4] ?? 'unknown' } : null,
    });
    case 'log-current': return String(currentLogIssue(JSON.parse(stdin() || '[]'), a[0]) ?? '');
    case 'log-stamp': return stampLogEntry(stdin());
    case 'log-has-entry': {
      const bodies = stdin().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      return hasLogEntry(bodies, readFileSync(a[0], 'utf8')) ? 'yes' : 'no';
    }
    case 'log-is-last': return isLastLogEntry(JSON.parse(stdin() || '{}').body, readFileSync(a[0], 'utf8')) ? 'yes' : 'no';
    case 'log-touch': return touchLogIssueBody(JSON.parse(stdin() || '{}'), readFileSync(a[0], 'utf8'), a[1]);
    case 'log-meta': {
      const issue = JSON.parse(stdin() || '{}');
      const meta = parseLogIssueBody(issue.body);
      return [
        `started=${meta.started ?? ''}`,
        `rotates_after=${meta.rotatesAfter ?? ''}`,
        `last_entry=${meta.lastEntry ?? ''}`,
      ].join('\n');
    }
    case 'split-body': return splitComment(String(a[0] ?? '').split(',').filter(Boolean).map(Number)).body;
    case 'split-children': {
      const found = splitChildren(stdin().split('\n').filter(Boolean));
      return found === null ? '' : found.join('\n');
    }
    case 'depth': { // stdin: one `child parent` pair per line, `-` for no parent
      const parents = {};
      for (const line of stdin().split('\n').map((l) => l.trim()).filter(Boolean)) {
        const [child, parent] = line.split(/\s+/);
        parents[Number(child)] = parent === '-' || parent === undefined ? null : Number(parent);
      }
      return String(depthOf(a[0], parents));
    }
    case 'can-split': return canSplit(a[0], a[1]) ? 'yes' : 'no';
    case 'log-read': return readableLogEntries(JSON.parse(stdin() || '{}').comments, a[0]).join('\n---\n');
    default:
      throw new Error(`unknown command: ${cmd}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.stdout.write(`${cli(process.argv.slice(2))}\n`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
