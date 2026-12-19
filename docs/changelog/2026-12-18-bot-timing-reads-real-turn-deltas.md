# 2026-12-18: the bot-timing route reads real turn deltas and fails loudly when blind

`/cron/anti-cheat-bot-timing` could not flag a real bot and always reported
`hands_scanned: 0` on clean runs. `detect_bot_timing_v1` partitioned `lag(ts)`
by `user_id` within each hand — dropping every single-action hand and measuring
all other seats' random thinking times across streets — and returned `0` rows
whenever `HAVING` matched nobody.

The route now calls `detect_bot_timing_v2` (Club Arena migration
`20261219033019`), which measures each voluntary player decision's latency from
the immediately preceding event on the same street in `hand_history.actions`
and always returns a JSONB scan receipt (`hands_scanned`, `playable_hands`,
`decisions_sampled`, `users_evaluated`, `suspects`).

- Missing receipt or `>= 5` playable hands with `0` sampled decisions answers HTTP 500.
- Horses and humans go through identical rules (`horses-are-players-in-every-detector.law.test.ts`).
- Measured over 15,000 production hands (140,527 voluntary turn decisions, 138
  accounts with 200+ decisions): minimum `std_ms = 1,008.73 ms` (0 false positives
  below `150 ms`).

Deploy after Club Arena migration `20261219033019` is installed.
