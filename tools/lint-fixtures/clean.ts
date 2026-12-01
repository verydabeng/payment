// expect-lint: (none) — exhaustive switch with no default is the approved shape
type Outcome = { kind: 'success' } | { kind: 'ambiguous' } | { kind: 'retryable' };
export function canFailover(o: Outcome): boolean {
  switch (o.kind) {
    case 'success':
    case 'ambiguous':
      return false;
    case 'retryable':
      return true;
  }
}
