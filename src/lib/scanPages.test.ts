import { describe, it, expect, vi } from 'vitest';
import { DEFAULT_SCAN_DEADLINE_MS, scanPages } from './scanPages.js';

const fixture = (total: number, failAt = -1) => {
  const range = vi.fn(async (from: number, to: number) => from === failAt
    ? { data: null, error: { message: 'read failed' } }
    : { data: Array.from({ length: Math.max(0, Math.min(total, to + 1) - from) }, (_, i) => ({ id: from + i })), error: null });
  return { range, build: () => ({ range }) as never };
};

describe('scanPages', () => {
  it.each([[0, 5000, 0, false], [2500, 5000, 2500, false], [3000, 3000, 3000, false], [3001, 3000, 3000, true]])(
    'streams %i matches with cap %i, preserving count and truncation', async (total, cap, count, truncated) => {
      const seen: number[] = [];
      const pageSizes: number[] = [];
      const result = await scanPages<{ id: number }>(fixture(total).build, cap, (rows) => {
        pageSizes.push(rows.length); seen.push(...rows.map((r) => r.id));
      });
      expect(result.count).toBe(count); expect(result.truncated).toBe(truncated);
      expect(result.deadlineHit).toBe(false);
      expect(seen).toEqual(Array.from({ length: count }, (_, i) => i));
      expect(Math.max(...pageSizes)).toBeLessThanOrEqual(1000);
      expect(result).not.toHaveProperty('rows');
    },
  );
  it('folds one page before asking for the next and never folds the ceiling probe', async () => {
    const s = fixture(2100);
    let folded = 0;
    const build = () => {
      expect(s.range.mock.calls.length).toBe(Math.ceil(folded / 1000));
      return s.build();
    };
    const result = await scanPages(build, 2000, (rows) => { folded += rows.length; });
    expect(folded).toBe(2000); expect(result.truncated).toBe(true); expect(result.deadlineHit).toBe(false);
  });
  it.each([0, 1000, 2000])('fails rather than claiming complete when read %i fails', async (failAt) => {
    await expect(scanPages(fixture(2100, failAt).build, 2000, () => {})).rejects.toThrow('read failed');
  });
  it.each([0, -1, 1001, 1.5])('rejects a page size that would silently under-read: %i', async (pageSize) => {
    await expect(scanPages(fixture(5).build, 100, () => {}, pageSize)).rejects.toThrow('pageSize');
  });
  it('stops cleanly with deadlineHit=true when wall-clock deadline elapses between pages', async () => {
    expect(DEFAULT_SCAN_DEADLINE_MS).toBe(90_000);
    let clock = 1_000;
    const seen: number[] = [];
    const s = fixture(5_000);
    const result = await scanPages<{ id: number }>(
      s.build,
      5_000,
      (rows) => {
        seen.push(...rows.map((r) => r.id));
        clock += 50_000;
      },
      500,
      { deadlineMs: 90_000, now: () => clock },
    );
    expect(result).toEqual({ count: 1_000, truncated: true, pages: 2, deadlineHit: true });
    expect(seen).toHaveLength(1_000);
    expect(s.range).toHaveBeenCalledTimes(2);
  });
  it('returns bounded deadlineHit=true rather than hanging forever on a stalled page', async () => {
    let calls = 0;
    const build = () => ({
      range: () => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve({
            data: Array.from({ length: 500 }, (_, i) => ({ id: i })),
            error: null,
          });
        }
        return new Promise(() => {});
      },
    }) as never;
    const result = await scanPages<{ id: number }>(build, 2_000, () => {}, 500, { deadlineMs: 40 });
    expect(result).toEqual({ count: 500, truncated: true, pages: 1, deadlineHit: true });
    expect(calls).toBe(2);
  });
  it.each([0, -5, Number.NaN])('rejects invalid deadlineMs: %s', async (deadlineMs) => {
    await expect(scanPages(fixture(5).build, 100, () => {}, 500, { deadlineMs })).rejects.toThrow('deadlineMs');
  });
});
