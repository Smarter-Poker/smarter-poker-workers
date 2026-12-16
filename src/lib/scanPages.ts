import { PAGE_SIZE } from './pagedSelect.js';
import { DeadlineExceededError, withDeadline } from './withDeadline.js';

export const DEFAULT_SCAN_DEADLINE_MS = 90_000;

interface ScanQuery {
  range(from: number, to: number): PromiseLike<{
    data: unknown;
    error: { message: string } | null;
  }>;
}

export interface ScanPagesOptions {
  /** Hard wall-clock deadline in ms (default 90_000). */
  deadlineMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

/** Read the existing newest-first, bounded scan without retaining earlier pages.
 * The caller must supply a fresh, totally ordered query for every page and
 * finish all reads before writing findings. A failed final probe is a failed
 * scan, not proof that the ceiling happened to cover the whole window.
 * Stops cleanly with `deadlineHit: true` when `deadlineMs` elapses. */
export async function scanPages<T>(
  build: () => ScanQuery,
  max: number,
  onPage: (rows: T[]) => void,
  pageSize = PAGE_SIZE,
  options: ScanPagesOptions = {},
): Promise<{ count: number; truncated: boolean; pages: number; deadlineHit: boolean }> {
  const deadlineMs = options.deadlineMs ?? DEFAULT_SCAN_DEADLINE_MS;
  if (!Number.isInteger(max) || max < 1 || !Number.isInteger(pageSize)
      || pageSize < 1 || pageSize > PAGE_SIZE) {
    throw new Error('scanPages requires a positive row cap and pageSize 1..1000');
  }
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    throw new Error('scanPages requires a positive finite deadlineMs');
  }
  const now = options.now ?? Date.now;
  const started = now();
  let count = 0;
  let pages = 0;
  while (count < max) {
    const remaining = deadlineMs - (now() - started);
    if (remaining <= 0) return { count, truncated: true, pages, deadlineHit: true };

    const want = Math.min(pageSize, max - count);
    let data: unknown;
    let error: { message: string } | null;
    try {
      ({ data, error } = await withDeadline(
        build().range(count, count + want - 1),
        remaining,
        `scanPages page ${pages + 1} (offset ${count})`,
      ));
    } catch (err) {
      if (err instanceof DeadlineExceededError) {
        return { count, truncated: true, pages, deadlineHit: true };
      }
      throw err;
    }
    pages += 1;
    if (error) throw new Error(error.message);
    if (!Array.isArray(data) || data.length > want) throw new Error('Invalid scan page');
    onPage(data as T[]);
    count += data.length;
    if (data.length < want) return { count, truncated: false, pages, deadlineHit: false };
  }
  const probeRemaining = deadlineMs - (now() - started);
  if (probeRemaining <= 0) return { count, truncated: true, pages, deadlineHit: true };
  let data: unknown;
  let error: { message: string } | null;
  try {
    ({ data, error } = await withDeadline(
      build().range(max, max),
      probeRemaining,
      `scanPages ceiling probe (offset ${max})`,
    ));
  } catch (err) {
    if (err instanceof DeadlineExceededError) {
      return { count, truncated: true, pages, deadlineHit: true };
    }
    throw err;
  }
  if (error) throw new Error(error.message);
  if (!Array.isArray(data) || data.length > 1) throw new Error('Invalid scan ceiling probe');
  return { count, truncated: data.length > 0, pages: pages + 1, deadlineHit: false };
}
