// expect-lint: payment/bounded-storage
// Shaped like the Workers KV binding; the rule matches the type name.
interface KVNamespace {
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<unknown>;
  put(key: string, value: string, options?: { expirationTtl?: number; expiration?: number }): Promise<void>;
}

export async function scanAndRemember(kv: KVNamespace): Promise<void> {
  await kv.list({ prefix: 'watch:' }); // every key, in one request
  await kv.put('seen:evt_1', '1'); // kept forever
  // Allowed: paged and expiring.
  await kv.list({ prefix: 'watch:', limit: 100 });
  await kv.put('seen:evt_2', '1', { expirationTtl: 86_400 });
}
