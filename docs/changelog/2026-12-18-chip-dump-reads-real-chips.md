# 2026-12-18: the chip-dump route reads real chips and says when it did not look

`/cron/anti-cheat-chip-dump` had never written a flag. `detect_chip_dump_v1`
counted only `players[].chips_invested`, which the engine does not write; the
`chip_dump` flag type is not in the table's CHECK, so an insert would have been
refused; and most runs hit the 30 s timeout re-reading 24 hours of hands.

The route now calls `detect_chip_dump_v2` (Club Arena migration
`20261219001932`), which takes chips from `hand_history.actions`, reads each cash
hand once and always returns the scanned count.

- No receipt, or hands with no chips in them, answers 500.
- A requested past window the rollup does not hold answers `ok: false`.
- The loss ratio counts pots in both directions. It used to be 100% for everyone.
- The bar is 30 pots, 80% one way, and 5,000 chips or 100 big blinds net.
- Flags are filed as `collusion`, as the operator review queue does. An open
  `chip_dump` row would end a Bankroll Challenge entry and refuse promo chips
  before anybody reviewed it.

No pair is left out by identity (`horses-are-players-in-every-detector.law.test.ts`).
Over 24 hours to 18:10 Chicago on December 18 the bar flags nobody: 11,354 hands,
1,811 directed pairs, and 76% one way at most over 30 pots.

Deploy after the migration is installed; before that the route answers 500.
