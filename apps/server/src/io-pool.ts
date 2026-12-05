// Drain in-flight operations before rejecting so callers can safely remove staging directories.
export async function forEachConcurrent<T>(items: readonly T[], action: (item: T) => Promise<void>, concurrency = 16): Promise<void> {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('Invalid I/O concurrency');
  let next = 0, failed = false, failure: unknown;
  await Promise.all(Array.from({length: Math.min(concurrency, items.length)}, async () => {
    while (!failed && next < items.length) {
      const item = items[next++];
      try { await action(item); }
      catch (error) { if (!failed) { failed = true; failure = error; } }
    }
  }));
  if (failed) throw failure;
}
