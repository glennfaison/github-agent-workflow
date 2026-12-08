// Tests for scripts/helpers.mjs. Run with: node --test tests/
// The marker fixtures are shared with tests/lib.test.sh, so the shell library and the JS reference
// have to agree on every case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const helpersPath = join(here, '..', 'skills', 'meta', 'agent-workflow-protocol', 'scripts', 'helpers.mjs');
const h = await import(helpersPath);
const fixtures = JSON.parse(readFileSync(join(here, 'fixtures', 'markers.json'), 'utf8'));

const asComment = (c) => ({
  body: c.body,
  author_association: c.author_association ?? 'OWNER',
  user: { login: c.login ?? 'maintainer' },
  ...(c.updated_at ? { created_at: c.updated_at, updated_at: c.updated_at } : {}),
});

for (const f of fixtures) {
  test(f.name, () => {
    const comments = f.comments.map(asComment);
    const trust = { selfLogin: 'agent-bot', trustedAuthors: f.trusted_authors ?? [] };
    const markers = h.markersOf(comments, trust);
    const e = f.expect;
    if ('lease_live' in e) assert.equal(h.leaseState(comments, trust)?.live ?? false, e.lease_live);
    if ('review_rounds' in e) assert.equal(h.reviewRounds(markers), e.review_rounds);
    if ('open_findings' in e) assert.equal(h.openFindings(markers), e.open_findings);
    if ('ready_sha' in e) assert.equal(h.readySha(markers), e.ready_sha);
    if ('shepherd_attempts' in e) assert.equal(h.shepherdAttempts(markers), e.shepherd_attempts);
    for (const [step, n] of Object.entries(e.failures ?? {})) assert.equal(h.failures(markers, step), n, step);
  });
}

test('ownLeaseComment finds this account\'s own lease comment for the step, and nothing else', () => {
  const lease = (step, run) => `Claimed by ${step} run ${run}.\n<!-- agent:lease step=${step} run=${run} expires=2099-01-01T00:00:00Z -->`;
  const comments = [
    { id: 1, login: 'agent-bot', body: lease('Triaging', 'r1') },
    { id: 2, login: 'agent-bot', body: lease('Implementing', 'r2') },
    { id: 3, login: 'maintainer', body: lease('Triaging', 'r3') },
    { id: 4, login: 'agent-bot', body: 'a plain comment' },
    { id: 5, login: 'agent-bot', body: lease('Triaging', 'r4') },
  ];
  assert.equal(h.ownLeaseComment(comments, 'agent-bot', 'Triaging'), 5, 'the last one, if older runs left several');
  assert.equal(h.ownLeaseComment(comments, 'agent-bot', 'Implementing'), 2);
  assert.equal(h.ownLeaseComment(comments, 'agent-bot', 'Reviewing'), null);
  assert.equal(h.ownLeaseComment(comments, 'maintainer', 'Implementing'), null, 'another account\'s comment is never ours');
  assert.equal(h.ownLeaseComment(comments, '', 'Triaging'), null, 'no login, no match');
  assert.equal(h.ownLeaseComment([{ id: 9, login: 'agent-bot', body: lease('Triaging2', 'r') }], 'agent-bot', 'Triaging'), null, 'a step name that only starts the same does not match');
});

test('own-lease CLI reads JSON lines and prints the id or nothing', () => {
  const run = (step, self, lines) => execFileSync('node', [helpersPath, 'own-lease', step, self], { input: lines.map((l) => JSON.stringify(l)).join('\n') }).toString().trim();
  const body = 'x\n<!-- agent:lease step=Triaging run=r expires=2099-01-01T00:00:00Z -->';
  assert.equal(run('Triaging', 'agent-bot', [{ id: 7, login: 'agent-bot', body }]), '7');
  assert.equal(run('Triaging', 'agent-bot', [{ id: 7, login: 'someone', body }]), '');
  assert.equal(run('Triaging', 'agent-bot', []), '');
});

test('the edit time of a lease comment orders leases but is never its expiry', () => {
  const trust = { selfLogin: 'agent-bot' };
  const c = (body, at) => ({ body, user: { login: 'agent-bot' }, author_association: 'NONE', updated_at: at, created_at: at });
  const now = new Date('2026-10-15T12:00:00Z');
  const state = h.leaseState([c('<!-- agent:lease step=Triaging run=a expires=2026-10-15T11:00:00Z -->', '2026-10-15T11:59:00Z')], trust, now);
  assert.equal(state.expires, '2026-10-15T11:00:00Z');
  assert.equal(state.live, false, 'edited a minute ago, but the lease in the marker ran out an hour ago');
});

test('isTrusted reads both the REST and the gh --json shapes', () => {
  assert.equal(h.isTrusted({ authorAssociation: 'COLLABORATOR', author: { login: 'x' } }), true);
  assert.equal(h.isTrusted({ author_association: 'CONTRIBUTOR', user: { login: 'x' } }), false);
  assert.equal(h.isTrusted({ author_association: 'NONE', user: { login: 'me' } }, { selfLogin: 'me' }), true);
  assert.equal(h.isTrusted({}, { selfLogin: '' }), false, 'an empty login never matches an empty self login');
});

test('durations: long, short and ISO forms agree', () => {
  const now = new Date('2026-10-15T12:00:00Z');
  for (const d of ['1 hour', '+1 hour', '1h', 'PT1H']) assert.equal(h.utcPlus(d, now), '2026-10-15T13:00:00Z', d);
  for (const d of ['30 minutes', '30m', 'PT30M']) assert.equal(h.utcPlus(d, now), '2026-10-15T12:30:00Z', d);
  for (const d of ['2 days', '2d', 'P2D']) assert.equal(h.utcPlus(d, now), '2026-10-17T12:00:00Z', d);
  assert.equal(h.utcPlus('-14 days', now), '2026-10-01T12:00:00Z');
  assert.equal(h.utcPlus('P1DT12H', now), '2026-10-17T00:00:00Z');
  assert.throws(() => h.utcPlus('soon', now), /unsupported duration/);
  assert.throws(() => h.utcPlus('P', now), /unsupported duration/);
});

test('run id: UTC stamp, a dash, the runner made safe', () => {
  const now = new Date('2026-10-15T13:47:00Z');
  assert.equal(h.makeRunId('grok', now), '20261015T134700Z-grok');
  assert.equal(h.makeRunId('my runner/1', now), '20261015T134700Z-my-runner-1');
  assert.equal(h.makeRunId('', now), '20261015T134700Z-unknown');
});

test('comment shapes end with their marker', () => {
  assert.equal(
    h.leaseComment('Triaging', 'r1', '2099-01-01T00:00:00Z').body,
    'Claimed by Triaging run r1 until 2099-01-01T00:00:00Z.\n<!-- agent:lease step=Triaging run=r1 expires=2099-01-01T00:00:00Z -->',
  );
  assert.match(h.leaseComment('Triaging', 'r1', '2099-01-01T00:00:00Z', 'renew').body, /^Lease renewed by/);
  assert.match(h.failureComment('Reviewing', 'r2', 'boom').body, /failed: boom\n<!-- agent:failure step=Reviewing run=r2 -->$/);
});

test('the CLI is what lib.sh calls', () => {
  const run = (...a) => execFileSync('node', [helpersPath, ...a], { encoding: 'utf8' }).trim();
  assert.match(run('run-id', 'grok'), /^\d{8}T\d{6}Z-grok$/);
  assert.match(run('utc-plus', '1 hour'), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(run('utc-epoch', '2020-01-01T00:00:00Z'), '1577836800');
  assert.throws(() => run('utc-plus', 'soon'));
});

// ---- run log ----------------------------------------------------------------------------------
const day = (d) => new Date(`2026-10-${String(d).padStart(2, '0')}T12:00:00Z`);

test('logWindowDays: whole days, otherwise two weeks', () => {
  assert.deepEqual(['14', '3', ' 7 ', 5].map(h.logWindowDays), [14, 3, 7, 5]);
  assert.deepEqual(['0', '-2', '1.5', 'two weeks', '', undefined].map(h.logWindowDays), Array(6).fill(14));
});

test('log issue body round-trips its dates and names the last entry', () => {
  const body = h.logIssueBody({ startedIso: '2026-10-16T04:25:01Z', rotatesIso: '2026-10-30T04:25:01Z',
    lastEntry: { at: '2026-10-17T18:33:40Z', step: 'Triaging', runId: 'R1' } });
  assert.deepEqual(h.parseLogIssueBody(body), { started: '2026-10-16T04:25:01Z', rotatesAfter: '2026-10-30T04:25:01Z', lastEntry: '2026-10-17T18:33:40Z' });
  assert.match(body, /Last entry:\*\* 2026-10-17T18:33:40Z \(Triaging, run R1\)/);
  assert.equal(h.parseLogIssueBody(h.logIssueBody({ startedIso: 'a', rotatesIso: 'b' })).lastEntry, null);
});

test('currentLogIssue: the lowest open window, else null', () => {
  const legacy = (number, createdAt) => ({ number, createdAt, body: 'Append-only run log. Covers roughly two weeks.' });
  assert.equal(h.currentLogIssue([legacy(359, '2026-10-16T10:00:00Z'), legacy(357, '2026-10-16T04:00:00Z')], 14, day(18)), 357);
  assert.equal(h.currentLogIssue([legacy(300, '2026-09-01T00:00:00Z')], 14, day(18)), null);
  assert.equal(h.currentLogIssue([], 14, day(18)), null);
  assert.equal(h.currentLogIssue([legacy(357, '2026-10-16T04:00:00Z')], 14, day(31)), null, 'past two weeks');
  assert.equal(h.currentLogIssue([legacy(357, '2026-10-16T04:00:00Z')], 30, day(31)), 357, 'a longer window keeps it');
  const own = { number: 5, createdAt: '2026-10-01T00:00:00Z', body: h.logIssueBody({ startedIso: '2026-10-01T00:00:00Z', rotatesIso: '2026-11-01T00:00:00Z' }) };
  assert.equal(h.currentLogIssue([own], 14, day(18)), 5, 'the issue own Rotates after wins');
});

test('stampLogEntry adds at:, keeps an existing one, and repairs literal \\n', () => {
  const now = new Date('2026-10-17T18:00:00Z');
  const noAt = '```yaml\nstep: A\nrun: R\nrunner: k\noutcome: "x"\nproblems_count: 0\n```\n**Outcome:** x';
  assert.match(h.stampLogEntry(noAt, now), /runner: k\nat: 2026-10-17T18:00:00Z\noutcome/);
  const full = h.formatLogComment({ step: 'A', runId: 'R', runner: 'k', outcome: 'x', at: now });
  assert.equal(h.stampLogEntry(full, new Date()), full);
  const escaped = '\\n\\n**Step:** B  **Run:** R2  **Runner:** k\\n**Outcome:** y\\n';
  const fixed = h.stampLogEntry(escaped, now);
  assert.match(fixed, /^\*\*At:\*\* 2026-10-17T18:00:00Z\n\*\*Step:\*\* B/);
  assert.ok(!fixed.includes('\\n'));
});

test('hasLogEntry: one entry per run and step', () => {
  const e = (step, run) => h.formatLogComment({ step, runId: run, runner: 'k', outcome: 'x' });
  assert.equal(h.hasLogEntry([e('Triaging', 'R1')], e('Triaging', 'R1')), true);
  assert.equal(h.hasLogEntry([e('Triaging', 'R1')], e('Triaging', 'R2')), false);
  assert.equal(h.hasLogEntry([e('Triaging', 'R1')], e('Reviewing', 'R1')), false);
  assert.equal(h.hasLogEntry([e('Triaging', 'R1')], 'no header at all'), false);
});

test('formatLogComment: at:, and both Problems and Things to improve unless idle', () => {
  const at = new Date('2026-10-17T18:00:00Z');
  const work = h.formatLogComment({ step: 'Triaging', runId: 'R', runner: 'k', outcome: '1 triaged', at });
  assert.match(work, /^at: 2026-10-17T18:00:00Z$/m);
  assert.match(work, /\*\*Problems:\*\* none\n\*\*Things to improve:\*\* none/);
  const idle = h.formatLogComment({ step: 'Triaging', runId: 'R', runner: 'k', outcome: 'nothing eligible', at });
  assert.ok(!idle.includes('Problems') && !idle.includes('Things to improve'));
  assert.match(h.formatLogComment({ step: 'A', runId: 'R', runner: 'k', outcome: 'x', automation: 'script it', at }), /Things to improve:\*\* script it/);
});

test('isIdleEntry and readableLogEntries', () => {
  const idle = h.formatLogComment({ step: 'Triaging', runId: 'R', runner: 'k', outcome: 'nothing eligible' });
  assert.equal(h.isIdleEntry(idle), true);
  assert.equal(h.isIdleEntry('**Outcome:** nothing eligible\n**Problems:** none\n**Things to improve:** none'), true);
  assert.equal(h.isIdleEntry('**Outcome:** nothing eligible\n**Problems:** failed: #4 x'), false);
  assert.equal(h.isIdleEntry('**Outcome:** nothing eligible\n**Things to improve:** script it'), false);
  assert.equal(h.isIdleEntry('**Outcome:** 1 merged'), false);
  const got = h.readableLogEntries([
    { body: idle, createdAt: '2026-10-17T00:00:00Z' },
    { body: '**Outcome:** 1 merged', createdAt: '2026-10-17T00:00:00Z' },
    { body: '**Outcome:** 1 merged (old)', createdAt: '2026-01-01T00:00:00Z' },
  ], '2026-10-01T00:00:00Z');
  assert.deepEqual(got, ['**Outcome:** 1 merged']);
});

test('isLastLogEntry: a retry of the entry the issue body names, without any comments', () => {
  const e = (step, run) => `step: ${step}\nrun: ${run}\nrunner: kilo\n`;
  const body = h.logIssueBody({ startedIso: '2026-11-30T04:25:10Z', rotatesIso: '2026-12-14T04:25:10Z', lastEntry: { at: '2026-12-07T23:26:38Z', step: 'Triaging', runId: '20261207T232638Z-kilo' } });
  assert.equal(h.isLastLogEntry(body, e('Triaging', '20261207T232638Z-kilo')), true);
  assert.equal(h.isLastLogEntry(body, e('Triaging', '20261207T000000Z-kilo')), false, 'another run');
  assert.equal(h.isLastLogEntry(body, e('Reviewing', '20261207T232638Z-kilo')), false, 'another step');
  assert.equal(h.isLastLogEntry(h.logIssueBody({ startedIso: 'a', rotatesIso: 'b' }), e('Triaging', 'R1')), false, 'none yet');
  assert.equal(h.isLastLogEntry('old legacy body', e('Triaging', 'R1')), false);
  assert.equal(h.isLastLogEntry(body, 'no header at all'), false);
});

test('touchLogIssueBody fills in a legacy body and names the entry', () => {
  const entry = h.formatLogComment({ step: 'Triaging', runId: 'R9', runner: 'k', outcome: 'x', at: new Date('2026-10-17T18:00:00Z') });
  const body = h.touchLogIssueBody({ body: 'old', createdAt: '2026-10-16T04:25:01Z' }, entry, 14);
  assert.deepEqual(h.parseLogIssueBody(body), { started: '2026-10-16T04:25:01Z', rotatesAfter: '2026-10-30T04:25:01Z', lastEntry: '2026-10-17T18:00:00Z' });
  assert.match(body, /\(Triaging, run R9\)/);
});

test('isCompliantBranchName matches the prs_for_issue branch heuristic', () => {
  assert.equal(h.isCompliantBranchName('feature/24-refuse-noncompliant-branch-names', 24), true);
  assert.equal(h.isCompliantBranchName('bugfix/12-login-timeout', 12), true);
  assert.equal(h.isCompliantBranchName('debt/3-cleanup', 3), true);
  assert.equal(h.isCompliantBranchName('feature/24-x', 24), true);
  assert.equal(h.isCompliantBranchName('Feature/24-x', 24), false, 'type must be lowercase');
  assert.equal(h.isCompliantBranchName('feature/25-x', 24), false, 'wrong issue number');
  assert.equal(h.isCompliantBranchName('feature/24', 24), false, 'missing slug');
  assert.equal(h.isCompliantBranchName('feature/24-', 24), false, 'trailing hyphen only');
  assert.equal(h.isCompliantBranchName('24-feature-x', 24), false, 'no type prefix');
  assert.equal(h.isCompliantBranchName('feature/N-topic', 24), false);
  assert.equal(h.isCompliantBranchName('', 24), false);
  assert.equal(h.branchNamePattern(7).source, '^[a-z]+\\/7-[a-z0-9]+(?:-[a-z0-9]+)*$');
});

test('laneHolder: the oldest live ready handoff of another PR holds the lane', () => {
  const now = new Date('2026-10-25T12:00:00Z');
  const pr = (number, readyAt) => ({ number, readyAt });
  assert.equal(h.laneHolder([pr(6, '2026-10-25T11:30:00Z'), pr(5, '2026-10-25T11:00:00Z')], 7, '2 hours', now), 5);
  assert.equal(h.laneHolder([pr(5, '2026-10-25T11:00:00Z')], 5, '2 hours', now), null, 'a PR never blocks itself');
  assert.equal(h.laneHolder([pr(5, '2026-10-25T09:59:00Z')], 7, '2 hours', now), null, 'a handoff past the TTL no longer holds it');
  assert.equal(h.laneHolder([pr(5, '2026-10-25T10:00:00Z')], 7, '2 hours', now), null, 'the TTL boundary is exclusive');
  assert.equal(h.laneHolder([pr(5, '2026-10-25T09:00:00Z')], 7, '4 hours', now), 5, 'a longer TTL keeps it');
  assert.equal(h.laneHolder([pr(5, '')], 7, '2 hours', now), null, 'no trusted ready handoff, no hold');
  assert.equal(h.laneHolder([], 7, '2 hours', now), null);
  assert.equal(h.laneHolder([pr('5', '2026-10-25T11:00:00Z')], '5', '2 hours', now), null, 'numbers compare as text or number');
});

test('lane-holder CLI reads candidates from stdin and prints the holder or nothing', () => {
  const run = (input) => execFileSync('node', [helpersPath, 'lane-holder', '7', '100 years'], { input, encoding: 'utf8' }).trim();
  assert.equal(run('[{"number":5,"readyAt":"2099-01-01T00:00:00Z"}]'), '5');
  assert.equal(run('[]'), '');
});

test('pathPatternToRegExp: the gitignore-style subset', () => {
  const hit = (pattern, path) => h.pathPatternToRegExp(pattern).test(path);
  assert.ok(hit('skills/**/SKILL.md', 'skills/a/SKILL.md'));
  assert.ok(hit('skills/**/SKILL.md', 'skills/a/b/SKILL.md'));
  assert.ok(hit('skills/**/SKILL.md', 'skills/SKILL.md'), '** also matches no directory');
  assert.ok(!hit('skills/**/SKILL.md', 'other/skills/a/SKILL.md'), 'a pattern with a slash is anchored');
  assert.ok(hit('/scripts/', 'scripts/lib.sh') && hit('/scripts/', 'scripts/a/b.sh'));
  assert.ok(!hit('/scripts/', 'a/scripts/x.sh'), 'a leading slash anchors at the root');
  assert.ok(hit('scripts/', 'a/scripts/x.sh'), 'a bare directory name matches at any depth');
  assert.ok(!hit('scripts/', 'scripts'), 'a trailing slash means a directory, so not a file of that name');
  assert.ok(hit('*.js', 'a/b/c.js') && !hit('*.js', 'c.json'));
  assert.ok(hit('docs/*', 'docs/a.md') && !hit('docs/*', 'docs/n/b.md'), 'a wildcard last segment stays in one directory');
  assert.ok(hit('docs/**', 'docs/n/b.md'));
  assert.ok(hit('README.md', 'x/README.md') && hit('/README.md', 'README.md') && !hit('/README.md', 'x/README.md'));
  assert.ok(hit('.github/workflows/', '.github/workflows/ci.yml'));
  assert.ok(hit('src/a?.ts', 'src/ab.ts') && !hit('src/a?.ts', 'src/a/.ts'));
  assert.ok(hit('a+b.txt', 'a+b.txt') && !hit('a+b.txt', 'aab.txt'), 'regex characters are literal');
  for (const none of ['', '   ', '# a comment', '!negated', '/']) assert.equal(h.pathPatternToRegExp(none), null, JSON.stringify(none));
});

test('protectedFiles: matches any pattern, and refuses a pattern it cannot read', () => {
  const files = ['README.md', 'skills/a/SKILL.md', 'scripts/lib.sh', 'docs/a.md'];
  assert.deepEqual(h.protectedFiles('skills/**/SKILL.md, /scripts/', files), ['skills/a/SKILL.md', 'scripts/lib.sh']);
  assert.deepEqual(h.protectedFiles('skills/**/SKILL.md\n/scripts/', files), ['skills/a/SKILL.md', 'scripts/lib.sh'], 'newline separated too');
  assert.deepEqual(h.protectedFiles('nothing/here', files), []);
  assert.deepEqual(h.protectedFiles('', files), [], 'no patterns protect nothing');
  assert.throws(() => h.protectedFiles('skills/, !docs/', files), /unsupported path pattern: !docs\//, 'it must not silently match nothing');
});

test('codeownersFor: the last matching rule wins, and a rule with no owner leaves a file unowned', () => {
  const text = [
    '# owners', '* @root', '/docs/ @docs-team @org/writers  # trailing comment', '*.js @js', 'skills/', 'lib/ a@example.com', '',
  ].join('\n');
  assert.deepEqual(h.codeownersFor(text, ['README.md']), ['@root']);
  assert.deepEqual(h.codeownersFor(text, ['docs/a.md']), ['@docs-team', '@org/writers']);
  assert.deepEqual(h.codeownersFor(text, ['m.js']), ['@js'], '*.js comes after * and wins');
  assert.deepEqual(h.codeownersFor(text, ['skills/x/SKILL.md']), [], 'skills/ names no owner, so the file is unowned');
  assert.deepEqual(h.codeownersFor(text, ['lib/a.js']), ['a@example.com'], 'lib/ comes after *.js, so the later rule wins');
  assert.deepEqual(h.codeownersFor(text, ['docs/a.md', 'm.js', 'README.md', 'm.js']), ['@docs-team', '@org/writers', '@js', '@root'], 'in order, without repeats');
  assert.deepEqual(h.codeownersFor('', ['a']), []);
  assert.deepEqual(h.codeownersFor(undefined, ['a']), []);
});

test('protected-files and codeowners CLI read JSON from stdin', () => {
  const run = (args, input) => execFileSync('node', [helpersPath, ...args], { input, encoding: 'utf8' }).trim();
  assert.equal(run(['protected-files', 'skills/'], '["skills/a.md","b.md"]'), 'skills/a.md');
  assert.equal(run(['protected-files', 'skills/'], '["b.md"]'), '');
  assert.equal(run(['codeowners'], JSON.stringify({ text: '* @a @b', files: ['x'] })), '@a\n@b');
  assert.throws(() => execFileSync('node', [helpersPath, 'protected-files', '!x'], { input: '["a"]', stdio: 'pipe' }), /unsupported path pattern/);
});

test('isGuidancePath recognises agent-facing files and nothing else', () => {
  for (const ok of ['AGENTS.md', 'CLAUDE.md', 'src/AGENTS.md', 'CONTRIBUTING.md', 'docs/CONTRIBUTING.md',
    '.github/copilot-instructions.md', '.github/instructions/ts.instructions.md', '.cursor/rules/a.mdc',
    '.github/PULL_REQUEST_TEMPLATE.md', '.github/ISSUE_TEMPLATE/bug.yml']) {
    assert.equal(h.isGuidancePath(ok), true, ok);
  }
  for (const no of ['README.md', 'docs/guide.md', 'node_modules/x/AGENTS.md', 'src/agents.ts', '']) {
    assert.equal(h.isGuidancePath(no), false, no);
  }
  assert.equal(h.isGuidancePath('docs/house-rules.md', 'docs/house-rules.md AGENTS.md'), true);
});

test('guidanceFiles filters, de-duplicates and sorts', () => {
  assert.deepEqual(h.guidanceFiles(['b.txt', 'CLAUDE.md', 'AGENTS.md', 'AGENTS.md']), ['AGENTS.md', 'CLAUDE.md']);
});

// ---- splitting an issue that is too large (references/split.md) ----------------------------------

test('splitComment ends with the marker that names every child', () => {
  const { body, marker } = h.splitComment([70, 71, 72]);
  assert.equal(marker, '<!-- agent:split children=70,71,72 -->');
  assert.ok(body.startsWith('Split into #70, #71, #72 because'));
  assert.equal(body.split('\n').at(-1), marker);
});

test('splitChildren reads the newest trusted marker, and is null for an issue that is not split', () => {
  const trust = { selfLogin: 'agent-bot', trustedAuthors: [] };
  const mk = (body, login = 'maintainer', assoc = 'OWNER') => ({ body, author_association: assoc, user: { login } });
  assert.equal(h.splitChildren(h.markersOf([mk('hello')], trust)), null);
  assert.deepEqual(h.splitChildren(h.markersOf([mk(h.splitComment([4, 5]).body)], trust)), [4, 5]);
  assert.deepEqual(h.splitChildren(h.markersOf([mk(h.splitComment([4, 5]).body), mk(h.splitComment([4, 5, 6]).body)], trust)), [4, 5, 6]);
  // a stranger's marker is not a marker (see Trust in the protocol)
  assert.equal(h.splitChildren(h.markersOf([mk(h.splitComment([9]).body, 'stranger', 'NONE')], trust)), null);
  assert.deepEqual(h.splitChildren(h.markersOf([mk(h.splitComment([9]).body, 'agent-bot', 'NONE')], trust)), [9]);
});

test('depthOf counts ancestors, and refuses what it did not read', () => {
  assert.equal(h.depthOf(5, { 5: null }), 0);
  assert.equal(h.depthOf(9, { 9: 7, 7: 5, 5: null }), 2);
  assert.throws(() => h.depthOf(9, { 9: 7 }), /parent of #7 was not read/, 'an unread parent must not look like the top of the tree');
  assert.throws(() => h.depthOf(1, { 1: 2, 2: 1 }), /own ancestor/);
  const long = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i + 1, i + 2]));
  assert.throws(() => h.depthOf(1, long), /ancestors/);
});

test('canSplit: an issue splits only below max_depth, and never when the depth is unknown', () => {
  assert.equal(h.canSplit(0, 1), true);
  assert.equal(h.canSplit(1, 1), false, 'a sub-issue is not split again with the default');
  assert.equal(h.canSplit(0, 0), false, 'max_depth=0 turns splitting off');
  assert.equal(h.canSplit(1, 2), true);
  assert.equal(h.canSplit('0', '1'), true, 'inputs arrive as text');
  for (const bad of [undefined, null, '', 'x', -1, 1.5, NaN]) assert.equal(h.canSplit(bad, 1), false, `depth ${String(bad)}`);
  for (const bad of [undefined, '', 'x', -1]) assert.equal(h.canSplit(0, bad), false, `max_depth ${String(bad)}`);
});

test('the cli agrees with the functions', () => {
  const run = (args, input = '') => execFileSync('node', [helpersPath, ...args], { input, encoding: 'utf8' }).trim();
  assert.equal(run(['can-split', '0', '1']), 'yes');
  assert.equal(run(['can-split', '1', '1']), 'no');
  assert.equal(run(['depth', '9'], '9 7\n7 5\n5 -\n'), '2');
  assert.equal(run(['split-children'], '<!-- agent:split children=3,4 -->\n'), '3\n4');
  assert.equal(run(['split-children'], '<!-- agent:lease step=Implementing run=a expires=2099-01-01T00:00:00Z -->\n'), '');
  assert.equal(run(['split-body', '3,4']), h.splitComment([3, 4]).body);
});
