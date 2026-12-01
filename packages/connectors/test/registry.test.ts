import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CONNECTORS } from '@payment/connectors';

const src = fileURLToPath(new URL('../src', import.meta.url));
const testDir = fileURLToPath(new URL('.', import.meta.url));

describe('connector registry', () => {
  const folders = readdirSync(src, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  it('every connector folder is registered, and every registration has a folder', () => {
    expect(CONNECTORS.map((c) => String(c.id)).sort()).toEqual(folders);
  });

  it('every connector has a contract test', () => {
    const tests = new Set(readdirSync(testDir));
    for (const id of folders)
      expect(tests.has(`${id}.contract.test.ts`), `${id}.contract.test.ts`).toBe(true);
  });

  it('ids are unique', () => {
    expect(new Set(CONNECTORS.map((c) => c.id)).size).toBe(CONNECTORS.length);
  });
});
