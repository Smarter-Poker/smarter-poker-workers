/**
 * Works through `items` with `size` of them in flight at all times.
 *
 * WHY (2026-12-18). The picture copy job took eight stories at a time and
 * waited for the slowest of the eight before starting the next eight, so one
 * publisher answering in 20 s left seven slots idle. A two-hourly turn copied
 * 72 to 136 pictures. Here a finished slot takes the next item at once.
 *
 * Nothing new starts after `deadline`. Returns true when items were left.
 */
export async function inPool<T>(
  items: readonly T[],
  size: number,
  deadline: number,
  work: (item: T) => Promise<void>,
): Promise<boolean> {
  let next = 0;
  const slot = async () => {
    while (next < items.length && Date.now() <= deadline) {
      const item = items[next++]!;
      await work(item).catch(() => undefined);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, slot));
  return next < items.length;
}
