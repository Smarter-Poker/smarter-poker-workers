/**
 * The keyset pager, which exists because the collusion detector DIED.
 *
 * Every case here is a property the old OFFSET pager did not have, and the
 * absence of each one cost something real on 2026-09-03:
 *   - no budget      -> the scan never returned, and the only signal was a
 *                       `killed` row written half an hour later by a sweeper
 *                       nobody was watching;
 *   - no total order -> OFFSET over rows sharing a millisecond can repeat one
 *                       row and skip another, silently;
 *   - newest-first   -> an interrupted scan left a hole in the middle of the
 *                       window instead of a resumable tail.
 */
import { describe, expect, it, vi } from 'vitest';
import { SERVER_MAX_ROWS, pagedSelectKeyset, type KeysetRow } from './pagedSelectKeyset.js';

interface Row extends KeysetRow {
  n: number;
}

/** A fake table of `count` rows, paged by (created_at, id). */
function fakeTable(count: number, sharedTimestamp = false) {
  const rows: Row[] = Array.from({ length: count }, (_, i) => ({
    id: `id-${String(i).padStart(6, '0')}`,
    // sharedTimestamp reproduces the real hazard: thousands of hands landing
    // inside the same millisecond.
    created_at: sharedTimestamp
      ? '2026-09-04T00:00:00.000Z'
      : new Date(1_700_000_000_000 + i * 1000).toISOString(),
    n: i,
  }));

  const calls: Array<{ afterCreatedAt: string | null; afterId: string | null; limit: number }> = [];

  const build = (afterCreatedAt: string | null, afterId: string | null) => ({
    limit: (n: number) => {
      calls.push({ afterCreatedAt, afterId, limit: n });
      let start = 0;
      if (afterCreatedAt !== null && afterId !== null) {
        start = rows.findIndex(
          (r) =>
            r.created_at > afterCreatedAt ||
            (r.created_at === afterCreatedAt && r.id > afterId),
        );
        if (start < 0) start = rows.length;
      }
      return Promise.resolve({ data: rows.slice(start, start + n), error: null });
    },
  });

  return { rows, calls, build: build as never };
}

describe('pagedSelectKeyset', () => {
  it('reads a whole window and reports it complete', async () => {
    const t = fakeTable(2_500);
    const res = await pagedSelectKeyset<Row>(t.build, {
      maxRows: 10_000,
      budgetMs: 60_000,
      pageSize: 1_000,
    });
    expect(res.rows).toHaveLength(2_500);
    expect(res.complete).toBe(true);
    expect(res.hitBudget).toBe(false);
    expect(res.hitRowCap).toBe(false);
    // Every row exactly once, in order.
    expect(new Set(res.rows.map((r) => r.id)).size).toBe(2_500);
    expect(res.rows[0]!.n).toBe(0);
    expect(res.rows[2_499]!.n).toBe(2_499);
  });

  it('reads every row exactly once even when they share a timestamp', async () => {
    // THE CORRECTNESS BUG THE OLD PAGER HAD. With OFFSET and a non-unique sort
    // key there is no total order, so a page boundary can repeat and skip.
    const t = fakeTable(3_000, true);
    const res = await pagedSelectKeyset<Row>(t.build, {
      maxRows: 10_000,
      budgetMs: 60_000,
      pageSize: 1_000,
    });
    expect(res.rows).toHaveLength(3_000);
    expect(new Set(res.rows.map((r) => r.id)).size).toBe(3_000);
    expect(res.complete).toBe(true);
  });

  it('stops on the time budget and says so, rather than never returning', async () => {
    // The whole point. A sweep that cannot finish returns what it has.
    const t = fakeTable(1_000_000);
    let clock = 0;
    const res = await pagedSelectKeyset<Row>(t.build, {
      maxRows: 1_000_000,
      budgetMs: 5_000,
      pageSize: 1_000,
      // Each page "costs" 2s, so the budget bites on the third check.
      now: () => (clock += 2_000) && clock,
    });
    expect(res.hitBudget).toBe(true);
    expect(res.complete).toBe(false);
    expect(res.rows.length).toBeGreaterThan(0);
    expect(res.rows.length).toBeLessThan(1_000_000);
    // And it hands back where to resume, so the tail is not lost.
    expect(res.cursorEnd).toBe(res.rows[res.rows.length - 1]!.created_at);
  });

  it('stops on the row ceiling and says so', async () => {
    const t = fakeTable(50_000);
    const res = await pagedSelectKeyset<Row>(t.build, {
      maxRows: 4_000,
      budgetMs: 60_000,
      pageSize: 1_000,
    });
    expect(res.rows).toHaveLength(4_000);
    expect(res.hitRowCap).toBe(true);
    expect(res.complete).toBe(false);
    expect(res.hitBudget).toBe(false);
  });

  it('reads ascending, so an interrupted run leaves a resumable tail', async () => {
    // Newest-first would leave the hole in the MIDDLE of the window, which is
    // the "never examined by anything and never would be" gap scanWindow.ts
    // exists to prevent.
    const t = fakeTable(5_000);
    const res = await pagedSelectKeyset<Row>(t.build, {
      maxRows: 2_000,
      budgetMs: 60_000,
      pageSize: 1_000,
    });
    expect(res.rows[0]!.n).toBe(0);
    expect(res.rows[1_999]!.n).toBe(1_999);
    expect(res.cursorEnd).toBe(t.rows[1_999]!.created_at);
  });

  it('handles an empty window without claiming truncation', async () => {
    const t = fakeTable(0);
    const res = await pagedSelectKeyset<Row>(t.build, { maxRows: 100, budgetMs: 60_000 });
    expect(res.rows).toHaveLength(0);
    expect(res.complete).toBe(true);
    expect(res.cursorEnd).toBeNull();
  });

  it('passes the cursor forward on every page after the first', async () => {
    const t = fakeTable(2_500);
    await pagedSelectKeyset<Row>(t.build, { maxRows: 10_000, budgetMs: 60_000, pageSize: 1_000 });
    expect(t.calls[0]!.afterCreatedAt).toBeNull();
    expect(t.calls[0]!.afterId).toBeNull();
    expect(t.calls[1]!.afterId).toBe('id-000999');
    expect(t.calls[2]!.afterId).toBe('id-001999');
  });

  it('propagates a read error rather than reporting a short clean scan', async () => {
    const build = (() => ({
      limit: () => Promise.resolve({ data: null, error: { message: 'boom' } }),
    })) as never;
    await expect(
      pagedSelectKeyset(build, { maxRows: 100, budgetMs: 60_000 }),
    ).rejects.toThrow('boom');
  });
});

describe('pagedSelectKeyset - the two limits nobody had exercised', () => {
  it('refuses a page size PostgREST would silently clamp', async () => {
    // `complete` is inferred from a SHORT PAGE. Ask for 5,000 and the server
    // returns 1,000 with a 200; every full page then reads as short, the loop
    // stops after one page, and the run calls the window COMPLETE and moves
    // the mark past everything it never read. The inference is only sound
    // while the page size is one the server will honour, and today that
    // holds by exact coincidence - 1000 is both.
    await expect(
      pagedSelectKeyset(() => ({}) as any, {
        maxRows: 10_000,
        budgetMs: 1_000,
        pageSize: SERVER_MAX_ROWS + 1,
      }),
    ).rejects.toThrow(/pageSize/);
  });

  it('reads nothing and reports nothing covered when the budget is already spent', async () => {
    // The branch the caller relies on to keep the mark exactly where it was.
    // Reachable in production when a container is under load and the run
    // starts late; unreachable with the real clock, which is why it needs an
    // injected one rather than being assumed dead and deleted.
    let calls = 0;
    const r = await pagedSelectKeyset(
      () => {
        calls += 1;
        return {} as any;
      },
      // The clock reads t0 when the loop starts and t0+500 at the first
      // budget check, so the budget is already spent before page one.
      { maxRows: 10, budgetMs: 100, now: (() => { let n = 0; return () => (n++ === 0 ? 1_000_000 : 1_000_500); })() },
    );
    expect(calls).toBe(0);
    expect(r.rows).toHaveLength(0);
    expect(r.cursorEnd).toBeNull();
    expect(r.hitBudget).toBe(true);
    expect(r.complete).toBe(false);
  });
});

describe('a single page cannot hang the whole read', () => {
  it('fails the page rather than waiting forever, and says which page', async () => {
    // THE DEFECT THIS PINS. The overall budget is checked BETWEEN pages, so a
    // page that never answers is never noticed: the loop cannot reach its own
    // check. On 2026-09-04 a run sat at `running` for ten minutes while the
    // identical read completed in 37 seconds from a laptop, and nothing said
    // which call it was on.
    let call = 0;
    await expect(
      pagedSelectKeyset<{ id: string; created_at: string }>(
        () => {
          call += 1;
          // Page 1 answers; page 2 never does.
          if (call === 1) {
            return {
              limit: () =>
                Promise.resolve({
                  data: Array.from({ length: 1000 }, (_, i) => ({
                    id: `id-${i}`,
                    created_at: '2026-09-04T00:00:00Z',
                  })),
                  error: null,
                }),
            } as any;
          }
          return { limit: () => new Promise(() => {}) } as any;
        },
        { maxRows: 5_000, budgetMs: 600_000, pageDeadlineMs: 40 },
      ),
    ).rejects.toThrow(/page 2 .* did not answer within 40ms/);
    expect(call).toBe(2);
  });

  it('catches budget-clamped DeadlineExceededError after page 1 and returns hitBudget: true instead of throwing', async () => {
    // Wave 2 regression: when remaining budgetMs - elapsed is smaller than
    // basePageDeadlineMs (30s) and a healthy page runs past the remaining
    // slice, catching DeadlineExceededError preserves page 1 rows & cursorEnd
    // instead of discarding progress and failing with HTTP 500.
    let call = 0;
    const folded: string[] = [];
    const res = await pagedSelectKeyset<Row>(
      () => {
        call += 1;
        const pageNum = call;
        return {
          limit: () =>
            new Promise((resolve) => {
              const delayMs = pageNum === 1 ? 25 : 80;
              setTimeout(() => {
                resolve({
                  data: Array.from({ length: 10 }, (_, i) => ({
                    id: `id-${pageNum}-${String(i).padStart(2, '0')}`,
                    created_at: new Date(1_700_000_000_000 + (pageNum * 100 + i) * 1000).toISOString(),
                    n: pageNum * 100 + i,
                  })),
                  error: null,
                });
              }, delayMs);
            }),
        } as any;
      },
      {
        maxRows: 100,
        budgetMs: 60,
        pageSize: 10,
        onPage: (batch) => {
          for (const row of batch) folded.push(row.id);
        },
      },
    );

    expect(call).toBe(2);
    expect(res.hitBudget).toBe(true);
    expect(res.hitRowCap).toBe(false);
    expect(res.complete).toBe(false);
    expect(res.pages).toBe(1);
    expect(res.count).toBe(10);
    expect(folded).toHaveLength(10);
    expect(res.cursorEnd).toBe(new Date(1_700_000_000_000 + 109 * 1000).toISOString());
  });

  it('still rethrows DeadlineExceededError when the very first page times out under a tight budget', async () => {
    await expect(
      pagedSelectKeyset<Row>(
        () => ({ limit: () => new Promise(() => {}) }) as any,
        { maxRows: 100, budgetMs: 30, pageSize: 10 },
      ),
    ).rejects.toThrow(/page 1 .* did not answer within/);
  });
});

describe('onPage keeps peak memory flat in maxRows', () => {
  it('folds each page and retains none of it', async () => {
    // The rows must reach the caller exactly once, in order, and the result
    // must not also hold them - otherwise the fold saves nothing, which is
    // the whole point of it.
    const page = (n: number, from: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `id-${String(from + i).padStart(4, '0')}`,
        created_at: new Date(1_700_000_000_000 + (from + i) * 1000).toISOString(),
      }));
    let served = 0;
    const seen: string[] = [];
    const r = await pagedSelectKeyset<{ id: string; created_at: string }>(
      () => ({
        limit: (n: number) => {
          const batch = served >= 2500 ? [] : page(Math.min(n, 2500 - served), served);
          served += batch.length;
          return Promise.resolve({ data: batch, error: null });
        },
      }) as any,
      {
        maxRows: 5_000,
        budgetMs: 60_000,
        onPage: (batch) => {
          for (const row of batch) seen.push(row.id);
        },
      },
    );

    expect(seen).toHaveLength(2500);
    expect(seen[0]).toBe('id-0000');
    expect(seen[2499]).toBe('id-2499');
    // Retained nothing, and still counted everything.
    expect(r.rows).toHaveLength(0);
    expect(r.count).toBe(2500);
    expect(r.complete).toBe(true);
  });

  it('still stops on the row cap when it is not retaining rows', async () => {
    // The cap used to be measured against the retained array. With onPage
    // that array is empty, so a cap read from it would never fire and the
    // read would run to the end of the window - the unbounded read this whole
    // change set exists to remove.
    let served = 0;
    const r = await pagedSelectKeyset<{ id: string; created_at: string }>(
      () => ({
        limit: (n: number) => {
          const batch = Array.from({ length: n }, (_, i) => ({
            id: `id-${served + i}`,
            created_at: new Date(1_700_000_000_000 + (served + i) * 1000).toISOString(),
          }));
          served += batch.length;
          return Promise.resolve({ data: batch, error: null });
        },
      }) as any,
      { maxRows: 2_500, budgetMs: 60_000, onPage: () => {} },
    );
    expect(r.count).toBe(2_500);
    expect(r.hitRowCap).toBe(true);
    expect(r.complete).toBe(false);
  });
});
