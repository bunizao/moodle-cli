/**
 * Sliding-window concurrency pool preserving input order.
 * Starts up to `limit` workers immediately and feeds the next item as soon as any worker finishes,
 * eliminating the chunk-barrier tail-latency stalls of batched Promise.all loops.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const concurrency = Math.max(1, Math.min(limit, items.length));
  if (concurrency === items.length) {
    return Promise.all(items.map((item, index) => run(item, index)));
  }
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await run(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

export interface Semaphore {
  run<T>(task: () => Promise<T>): Promise<T>;
}

/**
 * Shared FIFO concurrency semaphore for bounding total concurrent leaf I/O across
 * nested pipelines (e.g. units -> activities -> items -> inline images).
 */
export function createSemaphore(limit: number): Semaphore {
  const max = Math.max(1, Math.floor(limit));
  let active = 0;
  const waiters: Array<() => void> = [];
  return {
    async run<T>(task: () => Promise<T>): Promise<T> {
      if (active >= max) {
        await new Promise<void>((resolve) => { waiters.push(resolve); });
      } else {
        active += 1;
      }
      try {
        return await task();
      } finally {
        const next = waiters.shift();
        if (next) {
          // Transfer the active permit directly to the next waiter so newcomers cannot slip in.
          next();
        } else {
          active -= 1;
        }
      }
    },
  };
}
