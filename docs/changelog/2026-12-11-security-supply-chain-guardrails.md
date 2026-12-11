# 2026-12-11 Supply chain pins, sensitive-path reviews, incident plan

Security programme lane X2, 2026-12-11.

- Supply chain: every `uses:` under `.github/` is pinned to the full commit SHA its tag pointed at on 2026-12-11 (resolved with `git ls-remote`), with the release as a trailing comment; behaviour unchanged. `scripts/ci/check-actions-pinned.mjs` fails on an unpinned or unnamed reference; `scripts/ci/check-lockfile-integrity.mjs` fails on a lockfile entry not served over https from registry.npmjs.org with a sha512 hash (or from inside the repository). Both run in the required job, before any install.
- Agent guardrails: `.github/CODEOWNERS` is the sensitive-path register (no owners, per the 2026-11-11 decision). `scripts/ci/check-sensitive-paths-reviewed.mjs` (step `sensitive-paths-reviewed`) fails a pull request that touches one of those paths without a filled "Security review:" section; the body is re-read on a re-run, so editing it and re-running is enough. `docs/security/AGENT-ACCESS.md` lists what agents hold, by name.
- Incident plan: `docs/security/INCIDENT-RUNBOOK.md` points at the Club Arena runbook.
- `npm install` / `npm ci` still run install scripts: esbuild, sharp, puppeteer and Playwright need them, so `--ignore-scripts` was not applied.
