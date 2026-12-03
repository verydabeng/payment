/**
 * Run `fn` over `items`, `size` at a time: bounded fan-out (subrequest limits, provider rate limits)
 * without an `await` inside a loop. Use this instead of a for-await when batches must not overlap.
 */
export async function inBatches<T>(
  items: readonly T[],
  size: number,
  fn: (item: T) => Promise<unknown>,
): Promise<void> {
  if (items.length === 0) return;
  await Promise.all(items.slice(0, size).map(fn));
  await inBatches(items.slice(size), size, fn);
}
