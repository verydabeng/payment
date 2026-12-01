// expect-lint: @typescript-eslint/consistent-type-assertions
export function providerRef(body: unknown): string {
  return body as string;
}
