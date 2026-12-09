/**
 * Every runtime dependency is a deliberate decision: it ships in the Worker bundle (cold start, CPU),
 * widens the supply chain, and may do its own IO behind HttpTransport's back. Adding one means adding
 * it here with the reason. Internal packages may only depend downwards (ADR 0001 layering), so core
 * stays pure and connectors never reach into the gateway.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

const root = join(import.meta.dirname, '../../..');

/** Third-party runtime dependencies, with the reason each is worth its weight. */
const ALLOWED_RUNTIME: Readonly<Record<string, string>> = {
  zod: 'schema validation at every trust boundary (AGENTS.md: parse, never cast)',
};

/** Internal layering: a package may depend only on the packages listed for it. */
const LAYERS: Readonly<Record<string, readonly string[]>> = {
  '@payment/core': [],
  '@payment/security': ['@payment/core'],
  '@payment/connector-kit': ['@payment/core'],
  '@payment/connectors': ['@payment/core', '@payment/connector-kit'],
  '@payment/orchestrator': ['@payment/core', '@payment/connector-kit'],
  '@payment/gateway': [
    '@payment/core',
    '@payment/connector-kit',
    '@payment/connectors',
    '@payment/orchestrator',
    '@payment/security',
  ],
  // The demo page runs in the browser: it talks to the gateway over HTTP and imports no package.
  '@payment/web': [],
  '@payment/worker': [
    '@payment/core',
    '@payment/connector-kit',
    '@payment/connectors',
    '@payment/gateway',
    '@payment/orchestrator',
    '@payment/security',
  ],
};

const Manifest = z.object({
  name: z.string(),
  dependencies: z.record(z.string(), z.string()).optional(),
});

function manifests(): z.infer<typeof Manifest>[] {
  return ['packages', 'apps'].flatMap((dir) =>
    readdirSync(join(root, dir)).map((name) =>
      Manifest.parse(JSON.parse(readFileSync(join(root, dir, name, 'package.json'), 'utf8'))),
    ),
  );
}

describe('dependencies', () => {
  const all = manifests();

  it('finds the workspace packages', () => {
    expect(all.map((m) => m.name).sort()).toEqual(Object.keys(LAYERS).sort());
  });

  for (const m of all) {
    const deps = Object.keys(m.dependencies ?? {});
    it(`${m.name}: third-party runtime dependencies are allowlisted`, () => {
      const external = deps.filter((d) => !d.startsWith('@payment/'));
      expect(external.filter((d) => !(d in ALLOWED_RUNTIME))).toEqual([]);
    });
    it(`${m.name}: depends only on lower layers`, () => {
      const internal = deps.filter((d) => d.startsWith('@payment/'));
      const allowed = LAYERS[m.name] ?? [];
      expect(internal.filter((d) => !allowed.includes(d))).toEqual([]);
    });
  }

  it('the root manifest adds no runtime dependency beyond the allowlist', () => {
    const rootManifest = Manifest.parse(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')));
    const extra = Object.keys(rootManifest.dependencies ?? {}).filter((d) => !(d in ALLOWED_RUNTIME));
    expect(extra).toEqual([]);
  });
});
