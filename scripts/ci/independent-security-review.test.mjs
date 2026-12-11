// INDEPENDENT SECURITY REVIEW (2026-12-11).
//
// A pull request touching a money, sign-in, roles, workflow or guardrail path
// (or a migration whose change touches money, sign-in or roles) needs, beyond
// the body "Security review:" section, a review comment by a DIFFERENT agent
// session than the one in its commits, on the exact current head SHA. Pins:
// missing review fails, same-session review fails, stale-SHA review fails,
// a valid review passes, a non-sensitive pull request is unaffected, and the
// emergency path passes only with a recorded reason by a trusted commenter.
// Runs in the required job that runs sensitive-paths-reviewed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = join(ROOT, 'scripts/ci/check-sensitive-paths-reviewed.mjs');
const ir = await import(join(ROOT, 'scripts/ci/independent-security-review.mjs'));
const body = await import(SCRIPT);

const HEAD = 'c'.repeat(40);
const OLD = 'd'.repeat(40);
const AUTHOR = 'session_01AuthorAuthorAuthor';
const OTHER = 'session_01ReviewerReviewer';
const msg = (s) => `fix: something\n\nCo-Authored-By: x <y@z>\nClaude-Session: https://claude.ai/code/${s}\n`;
const comment = (text, association = 'OWNER', login = 'reviewer') => ({
  body: text,
  author_association: association,
  user: { login },
  created_at: '2026-12-11T20:00:00Z',
  html_url: 'https://github.com/o/r/pull/1#issuecomment-1',
});
const accept = (sha, s) => comment(`Independent security review: ACCEPT ${sha} — session ${s}\n\nChecked the grants.`);
const evalWith = (comments, messages = [msg(AUTHOR)]) =>
  ir.evaluateIndependentReview({ headSha: HEAD, sessions: ir.authorSessions(messages), comments });

test('missing review fails', () => {
  const r = evalWith([comment('LGTM')]);
  assert.equal(r.verdict, 'fail');
  assert.match(r.why, /no independent security review/);
});

test('a review from the authoring session fails', () => {
  const r = evalWith([accept(HEAD, AUTHOR)]);
  assert.equal(r.verdict, 'fail');
  assert.match(r.why, /authored this pull request/);
  // The session URL form is the same session.
  const r2 = evalWith([accept(HEAD, `https://claude.ai/code/${AUTHOR}`)]);
  assert.equal(r2.verdict, 'fail');
  // Any commit's session counts as an author, not just the head commit's.
  const r3 = evalWith([accept(HEAD, OTHER)], [msg(AUTHOR), `chore\n\nAgent-Session: ${OTHER}\n`]);
  assert.equal(r3.verdict, 'fail');
});

test('a review of an earlier head is stale and fails', () => {
  const r = evalWith([accept(OLD, OTHER)]);
  assert.equal(r.verdict, 'fail');
  assert.match(r.why, /stale/);
});

test('a valid independent review on the current head passes', () => {
  const r = evalWith([accept(OLD, OTHER), accept(HEAD, OTHER)]);
  assert.equal(r.verdict, 'pass');
  assert.equal(r.accepted[0].session, OTHER);
  // hyphen and colon separators read the same as an em dash
  assert.equal(evalWith([comment(`Independent security review: ACCEPT ${HEAD} - session ${OTHER}`)]).verdict, 'pass');
  assert.equal(evalWith([comment(`**Independent security review:** ACCEPT ${HEAD} : session ${OTHER}`)]).verdict, 'pass');
});

test('an independent REJECT of the head fails even beside an ACCEPT', () => {
  const rej = comment(`Independent security review: REJECT ${HEAD} - session session_01ThirdThirdThird`);
  assert.equal(evalWith([accept(HEAD, OTHER), rej]).verdict, 'fail');
});

test('a review by someone who is not an owner, member or collaborator is ignored', () => {
  const r = evalWith([comment(`Independent security review: ACCEPT ${HEAD} - session ${OTHER}`, 'NONE', 'drive-by')]);
  assert.equal(r.verdict, 'fail');
  assert.ok(r.notes.some((n) => /drive-by/.test(n)));
});

test('commits that name no session cannot show independence', () => {
  const r = evalWith([accept(HEAD, OTHER)], ['fix: no trailer']);
  assert.equal(r.verdict, 'fail');
  assert.match(r.why, /name no agent session/);
});

test('the emergency path passes only for the head, a trusted commenter and a real reason, and names who used it', () => {
  const why = 'login is down for every player, rollback of the auth change needed now';
  const ok = evalWith([comment(`Emergency security review override: ${HEAD} - ${why}`, 'MEMBER', 'oncall')]);
  assert.equal(ok.verdict, 'pass');
  assert.equal(ok.emergency.who, 'oncall');
  assert.equal(ok.emergency.reason, why);
  assert.equal(evalWith([comment(`Emergency security review override: ${HEAD} - outage`)]).verdict, 'fail');
  assert.equal(evalWith([comment(`Emergency security review override: ${OLD} - ${why}`)]).verdict, 'fail');
  assert.equal(evalWith([comment(`Emergency security review override: ${HEAD} - ${why}`, 'CONTRIBUTOR')]).verdict, 'fail');
});

test('the register modes: required paths, content-checked migrations and body-only entries', () => {
  const codeowners = readFileSync(join(ROOT, '.github/CODEOWNERS'), 'utf8');
  const reg = ir.parseRegisterModes(codeowners, body.patternToRegExp);
  const need = (files, contents = {}) =>
    ir.filesNeedingIndependentReview(files, reg, (f) => (f in contents ? contents[f] : null)).map((x) => x.file);
  for (const f of ["src/middleware/auth.ts", "src/routes/union-rakeback.ts", "src/index.ts", ".github/workflows/x.yml", "scripts/ci/check-sensitive-paths-reviewed.mjs", "scripts/ci/independent-security-review.mjs"]) {
    assert.deepEqual(need([f]), [f], f);
  }
  assert.deepEqual(need(["Dockerfile", "docker-compose.yml", "package-lock.json"]), []);
  assert.deepEqual(need(['README.md']), []);
});

function runCli({ files, prBody, evidence }) {
  const dir = mkdtempSync(join(tmpdir(), 'ir-'));
  writeFileSync(join(dir, 'files'), files.join('\n'));
  writeFileSync(join(dir, 'body'), prBody);
  const args = [SCRIPT, '--files', join(dir, 'files'), '--body', join(dir, 'body')];
  if (evidence) {
    writeFileSync(join(dir, 'ev.json'), JSON.stringify(evidence));
    args.push('--evidence', join(dir, 'ev.json'));
  }
  return spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME: '' } });
}

const FILLED = '## Security review:\nChecked who can call the route, the grants, the RLS policy and the refusal test.\n';

test('end to end: a sensitive pull request with only the body section now fails', () => {
  const r = runCli({ files: ['src/middleware/auth.ts'], prBody: FILLED, evidence: { head: HEAD, messages: [msg(AUTHOR)], comments: [] } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /DIFFERENT agent session/);
});

test('end to end: same-session and stale reviews fail, an independent one on the head passes', () => {
  const base = { files: ['.github/workflows/ci.yml'], prBody: FILLED };
  assert.equal(runCli({ ...base, evidence: { head: HEAD, messages: [msg(AUTHOR)], comments: [accept(HEAD, AUTHOR)] } }).status, 1);
  assert.equal(runCli({ ...base, evidence: { head: HEAD, messages: [msg(AUTHOR)], comments: [accept(OLD, OTHER)] } }).status, 1);
  const ok = runCli({ ...base, evidence: { head: HEAD, messages: [msg(AUTHOR)], comments: [accept(HEAD, OTHER)] } });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
});

test('end to end: a non-sensitive pull request is unaffected (no body section, no review)', () => {
  const r = runCli({ files: ['README.md'], prBody: '' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /no sensitive path touched/);
});

test('end to end: a body-only sensitive path still needs only the body section', () => {
  assert.equal(runCli({ files: ['Dockerfile'], prBody: FILLED }).status, 0);
  assert.equal(runCli({ files: ['Dockerfile'], prBody: '' }).status, 1);
});

test('the emergency override is printed as a warning with who used it', () => {
  const why = 'payments are failing for every player, this revert restores them';
  const r = runCli({
    files: ['src/routes/ledger-reconcile.ts'],
    prBody: FILLED,
    evidence: { head: HEAD, messages: [msg(AUTHOR)], comments: [comment(`Emergency security review override: ${HEAD} - ${why}`, 'OWNER', 'oncall-agent')] },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /::warning::EMERGENCY SECURITY REVIEW OVERRIDE used by oncall-agent/);
});

test('the required job runs this test', () => {
  const wf = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.match(wf, /node --test scripts\/ci\/independent\-security\-review\.test\.mjs/);
});
