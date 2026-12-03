// expect-lint: payment/no-module-state
// Shared by every request in the isolate: a per-request counter and an unbounded cache.
let requests = 0;
export const cache = new Map<string, string>();
// Allowed: a constant lookup table the type system won't let anyone mutate.
export const KNOWN: ReadonlySet<string> = new Set(['a', 'b']);

export function count(): number {
  requests += 1;
  return requests;
}
