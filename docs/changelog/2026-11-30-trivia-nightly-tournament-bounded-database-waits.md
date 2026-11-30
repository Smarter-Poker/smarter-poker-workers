# Trivia Nightly Tournament: Bounded Database Waits

Incident 3371896d. OpenClaw dispatches `/cron/trivia-nightly-tournament` every minute and gives it 90 seconds.

## What Happened

- 04:20-04:21 UTC, November 30: the route overran its 90 seconds twice. Trivia DDL was being applied through the MCP at the time, and the database stalled.
- 09:25-09:26 UTC: during a three-minute PostgREST PGRST002 storm, the first acquire returned 503 "Could not query the database for the schema cache". The route answered 500 `lease_unavailable` straight away and did not try again.

The client already aborts any single request after 20 seconds. Calls were bounded one at a time, but nothing bounded the invocation as a whole. Acquire, the 45 second tick loop, a final 20 second tick and a 20 second release could still add up to more than 90 seconds.

## What Changed

- The whole invocation now has one deadline: `NIGHTLY_HARD_DEADLINE_MS`, 75 seconds.
  - Acquire must finish within 20 seconds.
  - 10 seconds are always held back so the lease release gets its turn.
  - No tick starts with less than 2 seconds left.
- Each call is raced against its own timer. When the timer wins, the request is aborted.
- Retries are allowed only for PostgREST `PGRST001`, `PGRST002` and `PGRST003` at 503. Those errors prove the request never executed. They are retried with backoff (250 ms up to 4 seconds), and only inside the deadline.
- A tick that times out is reported as `tick_timeout_outcome_unknown` and is never sent again, because it may still have run. The same goes for a tick that throws or fails any other way. All of these return an honest 500.

The database-side causes are fixed in Club Arena PRs #12449 and #12450.

## Tests

`src/routes/trivia-nightly-tournament.test.ts`, in the "bounded database waits" block, covers:

- a hung acquire, a hung tick and a hung release;
- slow ticks;
- PGRST002 retried on acquire and on tick;
- a PGRST002 storm that stops at its deadline;
- statement timeout, a plain 503, PGRST002 at 500, and a thrown request, each never replayed.
