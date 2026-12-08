# One Scraper Outage Is One Alert (2026-12-08)

## What happened

On 2026-12-07 the Ops Mac stopped at 03:08 Chicago and came back at 10:10.
The PokerAtlas scraper runs on that Mac, so `venue_live_tables` went stale for
seven hours (last cycle saved 09:07 UTC, next cycle started 16:11:37 UTC, 62
seconds after boot). `/cron/scraper-watchdog` runs every two hours. It opened
one `ScraperStale` row at 10:00 UTC and then three separate critical
`ScraperDead` rows at 12:00, 14:00 and 16:00 UTC, each with its own event key,
and the owner's digest counted three unresolved critical alerts for one
outage.

## Why

The firing event key was `operationalEventKey(source, 'firing', severity,
alertState.last_alert_ms)`. `last_alert_ms` is rewritten on every alert, so
each later check of the same outage produced a new key and
`fn_record_operational_alert` (unique on source and event key) inserted a new
row instead of raising `delivery_count` on the first.

## The fix

`src/routes/scraper-watchdog.ts` stores the outage's identity
(`episode_key_ms`) in the alert state at the first alert of an unbroken
alerting spell and builds every firing key of that outage from it. Recovery
clears it. A new outage takes the previous outage's last alert time as its
identity, exactly as the first alert always did, so it never collides with an
earlier outage and a retried run whose state write was lost still lands on the
same row. Stale and dead keep separate keys, so an escalation is still one row
of each. An outage already alerting at deploy falls back to `last_alert_ms`
once and is stable from its next alert on.

Nothing is scheduled, no row is rewritten and no existing alert is closed by
this change.

## Proof

`src/routes/scraper-watchdog.one-outage-one-alert.test.ts` drives the real
route through the 2026-12-07 timeline with a stateful
`scraper_watchdog_state`: three DEAD checks land on one key and one resolved
twin clears it; a later outage gets a different key; stale then dead is one
row each; a retried first alert reuses its key. With the old key expression
the first three cases fail (3 keys instead of 1).
