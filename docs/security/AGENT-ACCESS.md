# Agent access (workers)

Who can do what to production from an agent session, and where it is recorded. The same page lives in all four repositories; this copy adds what is specific to smarter-poker-workers.

## What agents hold (names only, never values)

Measured 2026-12-11 from the workflows, CLAUDE.md files and runbooks of the
four repositories. "Where" is where the credential lives, not where to copy it
from. This document changes no token and no repository setting.

| Credential | Held by | Reach |
|---|---|---|
| Cloud-session git credential (push to agent branches) | Claude Code cloud sessions | read and push branches; cannot merge (protected `main`) |
| Fine-grained `GH_TOKEN` on the owner's Mac | Mac agent sessions | read and push; refused merge, auto-merge and rerun (CLAUDE.md 11) |
| `gh` CLI login (`Smarter-Poker`) on the owner's Mac | Mac agent sessions, the `counselors host_terminal` tool | full owner-level GitHub: merge, rerun, secrets, settings |
| GitHub App key `AUTOPILOT_APP_PRIVATE_KEY`, `GH_PAT`, `GH_ADMIN_PAT`, `VERCEL_UNIQUENESS_PAT` | workflows (repository secrets) | per-workflow `create-github-app-token` scope or PAT scope |
| Supabase MCP (project `kuklfnapbkmacvwxktbh`) | agent sessions | `execute_sql` as a postgres-family login: reads and writes everything, DDL refused only in the break and nightly windows |
| `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_JWT_SECRET`, `DATABASE_URL`, `SUPABASE_DB_PASSWORD` | Vercel envs, repository secrets, engine and workers hosts, the owner Mac's `.env` family | bypasses RLS; the JWT secret can mint any session |
| Vercel MCP and `VERCEL_TOKEN` | agent sessions, workflows | deployments, env vars, project pause, firewall |
| Hetzner SSH: `ca-engine`, `ca-backup` aliases (Mac `~/.ssh/config`), `HETZNER_SSH_PRIVATE_KEY`, `CA_ORIGIN_SSH_KEY`, `CA_RECORD_GATEWAY_SSH_KEY`, `WORKERS_SSH_PRIVATE_KEY`, `OPENCLAW_SSH_PRIVATE_KEY`, `YT_WORKER_SSH_PRIVATE_KEY`, `DEPLOY_MONITOR_WORKERS_SSH_KEY` | Mac sessions and workflows | root-level shell on the engine, Backup, static origin, workers and Open Claw hosts |
| `CRON_SECRET`, `INTERNAL_API_KEY`, `ADMIN_SECRET` / `ADMIN_ROUTE_SECRET` | Vercel, Open Claw VM, engine and workers hosts | machine doors of the scheduled and internal routes |
| Provider keys (Stripe, Prelude SMS, OpenAI, YouTube, RevenueCat, Capgo) | Vercel envs and repository secrets | payments, verification texts, paid APIs |
| Probe and QA identities (`PROBE_*`, `TEST_USER_*`, `SP_EMAIL`/`SP_PASS`, `*_QA_PASSWORD`) | repository secrets, Vercel | a signed-in non-owner account each |

## Recommended scoping per lane (not applied here)

- **Code lanes** (most agents): a cloud-session git credential that can push
  only `claude/*` branches, plus read-only database access. Give them a
  read-only Postgres role for `execute_sql` instead of a postgres-family login;
  migrations already reach production only from protected `main`.
- **Release custodian** (one at a time, CLAUDE.md 13): dispatch rights on the
  release workflows only; the SSH aliases on the Mac; no Vercel token.
- **Money and incident lanes**: the read-only role plus the owner-only
  emergency freeze through the SQL door; corrections still go through merged
  migrations.
- **Mac owner tools** (`gh` login, `.env` family, SSH aliases): highest
  privilege in the estate. Reach them only through the documented
  `counselors host_terminal` allow-list (read runs and logs, `gh run rerun
  --failed` for a proven flake, `gh pr ready`, `gh pr edit --base`); never
  merge, change settings or secrets, or delete from there.
- **Tokens**: replace `GH_PAT` and `GH_ADMIN_PAT` with GitHub App installation
  tokens scoped per workflow; set an expiry on every PAT; give each workflow
  job the least `permissions:` it needs.

## This repository

Repository secrets used by its workflows: WORKERS_HOST, WORKERS_HOST_KEY, WORKERS_SSH_PRIVATE_KEY, AUTOPILOT_APP_PRIVATE_KEY. The workers container holds SUPABASE_SERVICE_ROLE_KEY and CRON_SECRET in its host environment (docker-compose); every route sits behind the CRON_SECRET gate in `src/middleware/auth.ts`.

## How production actions are recorded

| Action | Where the record is |
|---|---|
| Code, workflow and migration changes | the pull request and its squash commit (author `Smarter-Poker` noreply, `Claude-Session:` trailer naming the agent session) |
| A merged migration reaching production | `apply-merged-migration.yml` run (Club Arena) and `supabase_migrations.schema_migrations` |
| An emergency DDL override | `public.ca_break_window_migration_overrides` (the reason is required) |
| Engine releases and cutovers | `stage-engine-release.yml` -> `auto-deploy-hetzner.yml` runs, the sealed release record, issue #11599 |
| Client publication | `publish-club-arena.yml` run and `build-info.json` on both origins; Vercel deployment record for World Hub and Commander |
| Money corrections | the migration header (CLAUDE.md 10.9), `chip_ledger`, the resolved `financial_alerts` row |
| Emergency money freeze | `public.ca_emergency_money_freeze` (actor and reason) and a critical `financial_alerts` row |
| Reliability incidents | `smarter_private.fn_claim_reliability_incident` claim events |
| Cross-lane asks | `COORDINATION-INBOX.md` (append-only) |
| Provider-side actions | Supabase, Vercel, GitHub and Hetzner audit logs (ask the provider in an incident) |

A read through the Supabase MCP `execute_sql` is not recorded anywhere in this
estate. Keep it read-only (CLAUDE.md: probes are a single self-aborting `DO`
block), and write what you read into your changelog.

## Rules that already bind every agent

- Never print, copy or paste a secret; never `source` an `.env`; never reveal
  keys through the Supabase CLI or Management API; never list another
  process's command line or environment (each one an incident on record).
- Never use the owner's personal account for a script or probe; the service
  identity is the role-`god` platform account (CLAUDE.md 10.10).
- Never retry a refused SSH login (fail2ban; CLAUDE.md 1.2.5).
- A pull request that touches a path in `.github/CODEOWNERS` needs a filled
  "Security review:" section (`sensitive-paths-reviewed`).

## Incidents

`docs/security/INCIDENT-RUNBOOK.md` in the Club Arena repository: freeze money,
sign everyone out, rotate keys (the table there says where each one lives),
maintenance mode, contacts.
