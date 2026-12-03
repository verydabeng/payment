// expect-lint: no-restricted-syntax
// Buffers the whole body, however large, before anything validates it. Use readBody().
export async function handle(req: Request): Promise<string> {
  return req.text();
}
