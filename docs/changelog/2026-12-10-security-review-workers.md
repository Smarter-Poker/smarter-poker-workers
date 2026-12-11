# 2026-12-10 Security review of smarter-poker-workers (lane W2-D)

First security review of this repository. Coordinator session
`session_013U37bXeGozRDe2kWtXGsJU`, swarm lane W2-D.

## What the service is

Hono service on the Hetzner workers VM (docker compose, image built on the
GitHub runner and streamed to the VM by `auto-deploy-workers.yml` on merge).
Called by the Open Claw dispatcher over the private network
(`WORKERS_BASE_URL`, default `http://10.0.0.3:8081`). Uses the Supabase
service role for every database call. `/health` is public; every `/cron/*`
route sits behind `ipAllowlist` then `requireCronSecret`.

## Fixed

| Finding | File | Fix | Test |
| --- | --- | --- | --- |
| SSRF: scrapers fetched feed links, sitemap links, PDF links found in scraped pages and registry URLs with `redirect: 'follow'` and no address check, so a feed item or redirect to 169.254.169.254 / 10.0.0.x / 127.0.0.1 would be fetched from inside the VM and its text stored | `src/routes/news-scraper.ts`, `venue-tournaments.ts`, `scrape-charity-schedules.ts`, `tour-schedule-scraper.ts`, `content-health-check.ts`, `src/lib/tourHtmlExtractor.ts`, `src/lib/tourPdfExtractor.ts` | new `src/lib/publicUrl.ts`: http(s) only, no credentials, default ports, every resolved address public, every redirect hop re-checked (`publicFetch`, `assertPublicUrl`) | `src/lib/publicUrl.test.ts` (address classes incl. mapped/NAT64/6to4 IPv6, redirect into 10.0.0.3 refused, structural pin on every call site) |
| `newsImageMirror` private-address check missed IPv4-mapped hex form, NAT64, 6to4, 198.18/15 | `src/lib/newsImageMirror.ts` | uses the shared `isPrivateAddress` | `publicUrl.test.ts`, existing `newsImageMirror.test.ts` |
| CRON_SECRET compared with `!==` (timing leak) and extra header words ignored | `src/middleware/auth.ts` | `secretMatches` (sha256 + `timingSafeEqual`), refuses a header with more than two words | `src/middleware/auth.test.ts` |
| Dependency advisories (hono, axios, ws, form-data, follow-redirects, qs, uuid, svix/resend, zod) | `package-lock.json` | `npm audit fix` (semver-compatible) | `npm audit --omit=dev`: 12 -> 1 |

## Found, not fixed

- `ipAllowlist` trusts `X-Forwarded-For` from ANY RFC1918 peer, and the
  dispatcher sets that header itself (`DISPATCHER_PRIVATE_IP`). So from any
  host on the private network or a container on the VM the IP allowlist can be
  claimed; CRON_SECRET is the only real gate. Not changed blind because the
  live peer address (docker gateway vs 10.0.0.x) cannot be read from here and
  a wrong guess would 403 every cron. Recommended: set `TRUSTED_PROXY_IPS`
  explicitly, add the dispatcher's real private IP to `ALLOWED_CRON_IPS`, then
  drop the blanket private-peer trust.
- DNS rebinding between the check and fetch's own resolution is not closed
  (needs a pinned-address dispatcher); documented in `publicUrl.ts`.
- `@hono/node-server` serveStatic advisory: `serveStatic` is not used.
- Secrets in history: pattern scan of all 329 commits found test fixtures
  only (no live keys). gitleaks is not installed in this container.

## Coverage

Every route registered in `src/index.ts` is behind the `/cron/*` auth chain
(read). All 36 outbound `fetch`/`http.get` sites were read: fixed-host
(x.ai, Resend, OneSignal, ESPN, YouTube, smarter.poker, microlink, noembed,
Google cache, cardplayer) = ok; dynamic-URL sites = fixed above;
`newsImageMirror`/`image-health-sweep` were already guarded. All PostgREST
`.or()` filters interpolate server-computed timestamps/constants/ids only (ok).
Outbound mail is plain text (ok). `/health` exposes env-key names and issue
kinds, never values (ok).
