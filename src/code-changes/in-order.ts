/**
 * `start` over `items`, at most `width` at a time, their results taken one by one in the items' own order — so what
 * depends on order (a budget, a list) reads as if they had run one after another, and no more than `width` results wait.
 */
export async function inOrder<T, R>(
  items: readonly T[],
  width: number,
  start: (item: T, index: number) => Promise<R>,
  take: (result: R, item: T, index: number) => void | Promise<void>,
): Promise<void> {
  const started = new Map<number, Promise<R>>();
  let next = 0;
  try {
    for (let i = 0; i < items.length; i++) {
      for (; next < items.length && next < i + Math.max(1, width); next++) {
        const running = start(items[next], next);
        // Its failure is told when its turn comes; until then it is nobody's.
        running.catch(() => {});
        started.set(next, running);
      }
      const result = await started.get(i)!;
      started.delete(i);
      await take(result, items[i], i);
    }
  } finally {
    // One failed: over only once the others under way are too, so that a retry does not run beside them.
    await Promise.allSettled(started.values());
  }
}
