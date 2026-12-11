#!/usr/bin/env node
// Lockfile integrity (supply-chain hardening, 2026-12-11).
//
// `npm ci` installs exactly what package-lock.json says, so the lockfile IS the
// dependency list. A pull request can quietly change a `resolved` URL to a
// lookalike host, to plain http, or to a git/tarball URL with no integrity
// hash, and the diff is thousands of lines nobody reads. This check refuses:
//   - any registry tarball not served over https from an allowed host
//     (default: registry.npmjs.org);
//   - any registry tarball without a sha512 `integrity` hash;
//   - git, github:, http: and other-host sources;
//   - a local (`file:` or relative) source that points outside the repository,
//     and a local tarball without an integrity hash.
// Local links into this repository (vendored packages) are allowed.
//
// Exit codes (CLAUDE.md 10.86): 0 clean, 1 violations, 2 could not tell.
//
// Usage: node scripts/ci/check-lockfile-integrity.mjs [--allowed-host h]... [lockfile...]
// With no lockfile arguments it checks every package-lock.json git tracks.

import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

export function checkLock(lock, { lockPath, repoRoot, allowedHosts }) {
  const problems = [];
  const v = lock.lockfileVersion;
  if (!(v >= 2) || typeof lock.packages !== 'object') {
    return [{ key: '(file)', why: `lockfileVersion ${v} has no "packages" map; regenerate with npm 7+` }];
  }
  const lockDir = dirname(lockPath);
  const inside = (p) => {
    const abs = resolve(lockDir, p);
    const rel = relative(repoRoot, abs);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
  };
  for (const [key, pkg] of Object.entries(lock.packages)) {
    if (key === '' || !pkg || typeof pkg !== 'object') continue;
    const res = pkg.resolved;
    if (res === undefined) {
      if (pkg.link || pkg.inBundle) continue;
      if (!key.includes('node_modules/')) continue; // a local workspace/vendor folder
      problems.push({ key, why: 'no "resolved" source and not a link' });
      continue;
    }
    if (typeof res !== 'string') {
      problems.push({ key, why: 'non-string "resolved"' });
      continue;
    }
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(res)?.[1]?.toLowerCase();
    if (scheme === 'https') {
      let host;
      try {
        host = new URL(res).hostname;
      } catch {
        problems.push({ key, why: `unparseable URL ${res}` });
        continue;
      }
      if (!allowedHosts.includes(host)) {
        problems.push({ key, why: `resolved from host ${host}, not one of ${allowedHosts.join(', ')}` });
        continue;
      }
      if (typeof pkg.integrity !== 'string' || !/^sha512-/.test(pkg.integrity)) {
        problems.push({ key, why: 'registry tarball without a sha512 integrity hash' });
      }
      continue;
    }
    if (scheme === 'file' || scheme === undefined) {
      const p = scheme === 'file' ? res.slice('file:'.length) : res;
      if (!inside(p)) {
        problems.push({ key, why: `local source ${res} is outside the repository` });
        continue;
      }
      if (/\.(tgz|tar\.gz|tar)$/.test(p) && !(typeof pkg.integrity === 'string' && /^sha512-/.test(pkg.integrity))) {
        problems.push({ key, why: `local tarball ${res} without a sha512 integrity hash` });
      }
      continue;
    }
    problems.push({ key, why: `source scheme "${scheme}:" is not allowed (${res.slice(0, 80)})` });
  }
  return problems;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const allowedHosts = [];
  const files = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--allowed-host') allowedHosts.push(args[(i += 1)]);
    else files.push(args[i]);
  }
  if (!allowedHosts.length) allowedHosts.push('registry.npmjs.org');
  let repoRoot;
  try {
    repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
    if (!files.length) {
      const listed = execFileSync('git', ['ls-files', '--', '*package-lock.json', 'package-lock.json'], {
        encoding: 'utf8',
        cwd: repoRoot,
      })
        .split('\n')
        .filter(Boolean);
      files.push(...listed.map((f) => resolve(repoRoot, f)));
    }
  } catch (err) {
    console.error(`UNKNOWN: could not list lockfiles with git: ${err.message}`);
    process.exit(2);
  }
  if (!files.length) {
    console.error('UNKNOWN: no package-lock.json found to check');
    process.exit(2);
  }
  let bad = 0;
  for (const f of files) {
    const abs = resolve(f);
    if (!existsSync(abs)) {
      console.error(`UNKNOWN: ${f} does not exist`);
      process.exit(2);
    }
    let lock;
    try {
      lock = JSON.parse(readFileSync(abs, 'utf8'));
    } catch (err) {
      console.error(`UNKNOWN: ${f} is not valid JSON: ${err.message}`);
      process.exit(2);
    }
    const problems = checkLock(lock, { lockPath: abs, repoRoot, allowedHosts });
    const rel = relative(repoRoot, abs);
    for (const p of problems) console.error(`::error file=${rel}::${p.key}: ${p.why}`);
    bad += problems.length;
    if (!problems.length) console.log(`OK: ${rel} (${Object.keys(lock.packages).length - 1} entries)`);
  }
  if (bad) {
    console.error(`\n${bad} lockfile entr${bad === 1 ? 'y' : 'ies'} failed the integrity rules.`);
    process.exit(1);
  }
}
