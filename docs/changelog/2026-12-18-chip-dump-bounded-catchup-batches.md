# Chip-dump worker catch-up runs in bounded 2,000-hand slices (2026-12-18)

## Why it broke
At `2026-12-19T04:30:00Z` (the first scheduled `/cron/anti-cheat-chip-dump` run after `detect_chip_dump_v2` installed), `smarter_private.chip_dump_scan_state` had `13,216` cash hands behind its initial 24-hour cold-start mark. The worker route requested `MAX_SCAN_HANDS = 10_000` in a single `detect_chip_dump_v2` call. Measured on production (`EXPLAIN (ANALYZE, BUFFERS)`), reading TOAST `actions` and evaluating `smarter_private.hand_chips_invested` costs `~1.11 ms` per hand (`1,666 ms` for `1,500` hands), so `10,000` hands requires `~11.1 s` — exceeding `detect_chip_dump_v2`'s `SET statement_timeout = '10s'`. Postgres cancelled the call at `10,236 ms` and rolled back `chip_dump_scan_state`, leaving the mark permanently stuck behind any `>= 9,000`-hand backlog.

## Fix & hardening
- Reduced `MAX_SCAN_HANDS` per `detect_chip_dump_v2` call to `2_000` (`~2.2 s` per transaction — well inside the `10 s` `statement_timeout` and below `scheduled_job_watch_v1()`'s `60%` / `6.0 s` warning threshold).
- Added a bounded catch-up loop (`MAX_CATCHUP_PASSES = 10`, `CATCHUP_RESERVE_MS = 20_000`) so each `2,000`-hand slice commits its `chip_dump_scan_state` mark before advancing, draining up to `20,000` cash hands in one cron invocation while executing steady-state 30-minute windows (`~450` hands) in a single `~0.5 s` pass.
- Added regression coverage in `src/routes/integrityScanStreaming.test.ts` pinning `MAX_SCAN_HANDS <= 2_500` and verifying multi-pass catch-up aggregation.
