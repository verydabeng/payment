// expect-lint: (none) — a connector may branch on its own id
export function isStripe(provider: string): boolean {
  return provider === 'stripe';
}
