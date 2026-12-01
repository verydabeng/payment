// expect-lint: payment/no-provider-branching
export function supportsPartialCapture(provider: string): boolean {
  return provider !== 'square';
}
