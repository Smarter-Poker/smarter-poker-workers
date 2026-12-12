/**
 * LAW: PACKAGE MANIFESTS AND BUILD PIPELINES HAVE NO FLOATING TAGS OR INSTALL HOOKS
 * (Wave 3 supply-chain hygiene, 2026-12-12).
 *
 * Complements scripts/ci/check-lockfile-integrity.mjs by guarding package.json,
 * Dockerfile, and ci.yml directly:
 *  - No dependency or devDependency may use floating tags (`latest`, `*`, `next`,
 *    `canary`, `beta`, `alpha`) or unpinned git/http/tarball URLs.
 *  - No package.json may declare dangerous install-time lifecycle scripts
 *    (`preinstall`, `install`, `postinstall`, `preuninstall`, `postuninstall`).
 *  - Both Dockerfile and CI install dependencies with `--ignore-scripts`.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..', '..');

const FLOATING_OR_REMOTE_SPEC_RE =
  /^(?:\*|latest|next|canary|beta|alpha|rc|x|X|git\+|https?:\/\/|github:|bitbucket:|gitlab:)/i;

const FORBIDDEN_LIFECYCLE_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'preuninstall',
  'postuninstall',
] as const;

interface PackageJsonShape {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

describe('package supply-chain hygiene law', () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as PackageJsonShape;

  it('has zero floating version tags (* / latest / next / remote URLs) in package.json', () => {
    const violations: string[] = [];
    for (const section of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
    ] as const) {
      const deps = pkg[section] ?? {};
      for (const [name, spec] of Object.entries(deps)) {
        const trimmed = String(spec).trim();
        if (!trimmed || FLOATING_OR_REMOTE_SPEC_RE.test(trimmed)) {
          violations.push(`${section}.${name}=${trimmed}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('has zero install/uninstall lifecycle scripts in package.json', () => {
    const scripts = pkg.scripts ?? {};
    const found = FORBIDDEN_LIFECYCLE_SCRIPTS.filter((hook) => Object.prototype.hasOwnProperty.call(scripts, hook));
    expect(found).toEqual([]);
  });

  it('enforces --ignore-scripts in Dockerfile and CI dependency installs', () => {
    const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
    const ciYml = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(dockerfile).toMatch(/npm ci[^\n]*--ignore-scripts/);
    expect(ciYml).toMatch(/npm ci[^\n]*--ignore-scripts/);
  });
});
