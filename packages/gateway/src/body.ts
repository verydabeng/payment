import { err, ok, type Result } from '@payment/core';

/** API and webhook bodies are small JSON documents; anything larger is refused before parsing. */
export const MAX_BODY_BYTES = 16 * 1024;

/**
 * Read a request body, stopping as soon as it exceeds `max` bytes (declared or streamed). The ONLY
 * place in the gateway allowed to read a body (lint: no-restricted-syntax), so an attacker can't make
 * a request buffer megabytes before validation.
 */
export async function readBody(
  req: Request,
  max: number = MAX_BODY_BYTES,
): Promise<Result<string, 'too_large'>> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > max) return err('too_large');
  if (req.body === null) return ok('');
  const reader = req.body.getReader();
  const chunks = await drain(reader, max, [], 0);
  if (chunks === null) {
    await reader.cancel();
    return err('too_large');
  }
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  chunks.reduce((offset, c) => {
    bytes.set(c, offset);
    return offset + c.length;
  }, 0);
  return ok(new TextDecoder().decode(bytes));
}

async function drain(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  max: number,
  chunks: readonly Uint8Array[],
  size: number,
): Promise<readonly Uint8Array[] | null> {
  const { done, value } = await reader.read();
  if (done) return chunks;
  const total = size + value.length;
  return total > max ? null : drain(reader, max, [...chunks, value], total);
}
