// SUPPLY CHAIN AND SENSITIVE-PATH GUARDRAILS (2026-12-11).
//
// Pins three things, and that a required job runs each of them (a check
// nobody runs is not a check):
//   1. every GitHub Action this repository uses is pinned to a full commit SHA
//      with its release named in a trailing comment
//      (scripts/ci/check-actions-pinned.mjs);
//   2. every package-lock.json resolves only from https://registry.npmjs.org
//      with a sha512 integrity hash, or from a path inside this repository
//      (scripts/ci/check-lockfile-integrity.mjs);
//   3. a pull request touching a path in .github/CODEOWNERS carries a filled
//      "Security review:" section (scripts/ci/check-sensitive-paths-reviewed.mjs),
//      and every CODEOWNERS entry still names something that exists.
// Before 2026-12-11 every workflow here used mutable tags (actions/checkout@v4),
// so the "this repository" assertion of test 1 failed on main.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WORKFLOW = 'ci.yml';
const JOB = 'checks';
const ci = (f) => join(ROOT, 'scripts/ci', f);
const pins = await import(ci('check-actions-pinned.mjs'));
const locks = await import(ci('check-lockfile-integrity.mjs'));
const review = await import(ci('check-sensitive-paths-reviewed.mjs'));
const SHA = 'a'.repeat(40);

test('a mutable tag, a branch or an unnamed SHA is refused; a pinned SHA with its release passes', () => {
  assert.equal(pins.classifyUses('actions/checkout@v4').ok, false);
  assert.equal(pins.classifyUses('actions/checkout@main').ok, false);
  assert.equal(pins.classifyUses(`actions/checkout@${SHA.slice(0, 12)} # v4`).ok, false);
  assert.equal(pins.classifyUses(`actions/checkout@${SHA}`).ok, false, 'a SHA must name its release');
  assert.equal(pins.classifyUses('docker://node:20').ok, false);
  assert.equal(pins.classifyUses(`actions/checkout@${SHA} # v4.4.0`).ok, true);
  assert.equal(pins.classifyUses(`"actions/cache/restore@${SHA}" # v4.3.0`).ok, true);
  assert.equal(pins.classifyUses('./.github/actions/local').ok, true);
  assert.equal(pins.classifyUses(`docker://node@sha256:${'b'.repeat(64)}`).ok, true);
  const { count, findings } = pins.scanText(
    `steps:\n  - uses: actions/checkout@v4\n  - name: x\n    uses: actions/setup-node@${SHA} # v4.4.0\n  # uses: commented@v1\n`
  );
  assert.equal(count, 2);
  assert.deepEqual(findings.map((f) => f.line), [2]);
});

test('a file listed as pending may wait, and the list only shrinks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pins-'));
  const wf = join(dir, '.github', 'workflows');
  execFileSync('mkdir', ['-p', wf]);
  writeFileSync(join(wf, 'owned-elsewhere.yml'), 'steps:\n  - uses: actions/checkout@v4\n');
  writeFileSync(join(wf, 'mine.yml'), `steps:\n  - uses: actions/checkout@${SHA} # v4.4.0\n`);
  const pendingPath = join(dir, '.github', 'actions-pin-pending.json');
  const setPending = (files) => writeFileSync(pendingPath, JSON.stringify({ files }));
  setPending({ '.github/workflows/owned-elsewhere.yml': 'the release custodian owns it' });
  let r = pins.scanRepo(dir);
  assert.deepEqual(r.violations, []);
  assert.deepEqual(r.waiting.map((w) => w.file), ['.github/workflows/owned-elsewhere.yml']);
  setPending({ '.github/workflows/mine.yml': 'stale entry' });
  r = pins.scanRepo(dir);
  assert.ok(r.violations.some((v) => v.file === '.github/workflows/mine.yml' && /remove it/.test(v.why)));
  assert.ok(r.violations.some((v) => v.file === '.github/workflows/owned-elsewhere.yml'));
  setPending({ '.github/workflows/gone.yml': 'deleted file' });
  r = pins.scanRepo(dir);
  assert.ok(r.violations.some((v) => v.ref === '.github/workflows/gone.yml'));
});

test('every action in this repository is pinned to a commit SHA', () => {
  const r = pins.scanRepo(ROOT);
  assert.ok(!r.unknown, r.unknown);
  assert.ok(r.total > 0, 'found no action references at all');
  assert.deepEqual(r.violations, [], JSON.stringify(r.violations.slice(0, 10), null, 2));
  const pendingNow = pins.readPending(ROOT);
  for (const [file, why] of Object.entries(pendingNow)) assert.ok(String(why).length >= 20, `${file}: say why it waits`);
});

const opts = (lockPath = join(ROOT, 'package-lock.json')) => ({
  lockPath,
  repoRoot: ROOT,
  allowedHosts: ['registry.npmjs.org'],
});
const lock = (packages) => ({ lockfileVersion: 3, packages: { '': {}, ...packages } });
const reg = (name) => `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`;

test('a lockfile entry from another host, over http, from git or without integrity is refused', () => {
  const good = { resolved: reg('a'), integrity: 'sha512-xyz' };
  assert.deepEqual(locks.checkLock(lock({ 'node_modules/a': good }), opts()), []);
  const bad = locks.checkLock(
    lock({
      'node_modules/b': { resolved: 'https://registry.npmjs.org.evil.example/b.tgz', integrity: 'sha512-x' },
      'node_modules/c': { resolved: 'http://registry.npmjs.org/c/-/c-1.0.0.tgz', integrity: 'sha512-x' },
      'node_modules/d': { resolved: 'git+ssh://git@github.com/x/d.git#abc' },
      'node_modules/e': { resolved: reg('e') },
      'node_modules/f': { resolved: reg('f'), integrity: 'sha1-abc' },
      'node_modules/g': { resolved: 'file:../../outside/g.tgz', integrity: 'sha512-x' },
      'node_modules/h': { resolved: 'file:vendor/h.tgz' },
    }),
    opts()
  );
  assert.deepEqual(bad.map((p) => p.key).sort(), ['b', 'c', 'd', 'e', 'f', 'g', 'h'].map((k) => `node_modules/${k}`));
  assert.deepEqual(locks.checkLock({ lockfileVersion: 1, dependencies: {} }, opts()).length, 1);
  assert.deepEqual(
    locks.checkLock(lock({ 'node_modules/v': { resolved: 'vendor/v', link: true }, vendor: { version: '1.0.0' } }), opts()),
    []
  );
});

test('every lockfile in this repository passes the integrity rules', () => {
  const files = execFileSync('git', ['ls-files', '--', '*package-lock.json', 'package-lock.json'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);
  assert.ok(files.length > 0);
  for (const f of files) {
    const abs = join(ROOT, f);
    assert.deepEqual(locks.checkLock(JSON.parse(readFileSync(abs, 'utf8')), opts(abs)), [], f);
  }
});

const CODEOWNERS = readFileSync(join(ROOT, '.github/CODEOWNERS'), 'utf8');

test('CODEOWNERS patterns match the paths they name, and every entry still exists', () => {
  const re = (p) => review.patternToRegExp(p);
  assert.ok(re('/supabase/migrations/').test('supabase/migrations/x.sql'));
  assert.ok(!re('/supabase/migrations/').test('supabase/migrationsx.sql'));
  assert.ok(re('/next.config.js').test('next.config.js'));
  assert.ok(!re('/next.config.js').test('sub/next.config.js'));
  assert.ok(re('/src/services/Cashier*').test('src/services/CashierTicketBook.ts'));
  assert.ok(re('docs/**/*.md').test('docs/a/b/c.md'));
  assert.ok(re('*.sql').test('deep/x.sql'));
  const patterns = review.parseCodeowners(CODEOWNERS);
  assert.ok(patterns.length >= 5, 'the register is empty');
  assert.ok(!patterns.some((p) => p.pattern === '*'), 'a catch-all is not a register entry');
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n').filter(Boolean);
  const stale = patterns.filter((p) => !tracked.some((f) => p.re.test(f)) && !existsSync(join(ROOT, p.pattern)));
  assert.deepEqual(stale.map((p) => p.pattern), [], 'CODEOWNERS names paths that no longer exist');
});

test('a pull request touching a sensitive path needs a filled Security review section', () => {
  const files = ['.github/workflows/ci.yml', 'README.md'];
  const filled =
    '## Summary\nx\n\n## Security review:\nChecked the workflow keeps contents: read and that every new action is pinned to a SHA.\n';
  assert.equal(review.evaluate({ files: ['README.md'], body: '', codeowners: CODEOWNERS }).verdict, 'pass');
  assert.equal(review.evaluate({ files, body: '', codeowners: CODEOWNERS }).verdict, 'fail');
  for (const body of [
    '## Security review:\n<!-- name what you checked -->\n',
    '## Security review: n/a\n',
    '## Security review:\nlooks fine\n',
    '## Security review:\n\n## Next\nChecked the workflow keeps contents: read and pins every new action.\n',
  ]) {
    assert.equal(review.evaluate({ files, body, codeowners: CODEOWNERS }).verdict, 'fail', body);
  }
  assert.equal(review.evaluate({ files, body: filled, codeowners: CODEOWNERS }).verdict, 'pass');
  assert.equal(
    review.evaluate({ files, body: '**Security review:** checked that the job token stays read-only and actions stay pinned to SHAs', codeowners: CODEOWNERS }).verdict,
    'pass'
  );
  assert.equal(review.evaluate({ files, body: filled, codeowners: '*\n' }).verdict, 'unknown');
  // The CLI, end to end, on a body-only entry (a lockfile). A workflow or other
  // "required" entry also needs an independent review since 2026-12-11, so a
  // filled body alone now fails there (independent-security-review.test.mjs).
  const dir = mkdtempSync(join(tmpdir(), 'spr-'));
  writeFileSync(join(dir, 'files'), ['package-lock.json', 'README.md'].join('\n'));
  writeFileSync(join(dir, 'workflow'), files.join('\n'));
  writeFileSync(join(dir, 'empty'), '');
  writeFileSync(join(dir, 'filled'), filled);
  const run = (b) =>
    spawnSync(process.execPath, [ci('check-sensitive-paths-reviewed.mjs'), '--files', join(dir, 'files'), '--body', join(dir, b)], {
      cwd: ROOT,
      encoding: 'utf8',
    }).status;
  assert.equal(run('empty'), 1);
  assert.equal(run('filled'), 0);
  const workflowRun = spawnSync(
    process.execPath,
    [ci('check-sensitive-paths-reviewed.mjs'), '--files', join(dir, 'workflow'), '--body', join(dir, 'filled')],
    { cwd: ROOT, encoding: 'utf8' }
  );
  assert.equal(workflowRun.status, 1, 'a workflow change needs the independent review as well as the body');
});

test(`the required job ${JOB} runs all three checks`, () => {
  const text = readFileSync(join(ROOT, '.github/workflows', WORKFLOW), 'utf8');
  const start = text.search(new RegExp(`^  ${JOB}:\\s*$`, 'm'));
  assert.ok(start >= 0, `job ${JOB} not found in ${WORKFLOW}`);
  const rest = text.slice(start + 1);
  const next = rest.search(/^  [A-Za-z0-9_-]+:\s*$/m);
  const job = next === -1 ? rest : rest.slice(0, next);
  for (const script of ['check-actions-pinned.mjs', 'check-lockfile-integrity.mjs', 'check-sensitive-paths-reviewed.mjs']) {
    assert.match(job, new RegExp(`node scripts/ci/${script.replace('.', '\\.')}`), `${JOB} does not run ${script}`);
  }
  assert.match(job, /supply-chain-and-sensitive-paths\.test\.mjs/, `${JOB} does not run this test`);
  // Our two steps, and nothing advisory about them (CLAUDE.md: an advisory check is not a check).
  const from = job.indexOf('- name: Every action is pinned to a commit SHA');
  const review = job.indexOf('- name: sensitive-paths-reviewed');
  assert.ok(from >= 0 && review > from, 'the two guardrail steps are missing or out of order');
  const after = job.slice(review + 1).search(/\n\s*- (?:name|uses):/);
  const ours = job.slice(from, after === -1 ? job.length : review + 1 + after);
  assert.doesNotMatch(ours, /continue-on-error/, 'an advisory check is not a check');
  assert.match(ours, /if: github\.event_name == 'pull_request'/);
});
