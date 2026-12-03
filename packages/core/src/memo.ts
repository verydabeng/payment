/**
 * Memoize per object identity: per isolate `env`, per pepper `SecretValue`. The cached value lives
 * exactly as long as the key object. This is the ONE sanctioned way to keep state across requests
 * (lint: payment/no-module-state); anything else at module scope leaks between tenants and requests.
 */
export function memoizeByObject<K extends object, V>(build: (key: K) => V): (key: K) => V {
  const cache = new WeakMap<K, V>();
  return (key) => {
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const value = build(key);
    cache.set(key, value);
    return value;
  };
}
