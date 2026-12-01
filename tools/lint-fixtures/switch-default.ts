// expect-lint: @typescript-eslint/switch-exhaustiveness-check
type Outcome = { kind: 'success' } | { kind: 'ambiguous' };
export function canFailover(o: Outcome): boolean {
  switch (o.kind) {
    case 'success':
      return false;
    default:
      return true;
  }
}
