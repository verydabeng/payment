/**
 * Builds the demo page (apps/web) into apps/web/dist, which the Worker serves as static assets.
 * Wrangler runs it before `wrangler dev` and `wrangler deploy` (build.command in wrangler.jsonc).
 */
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const web = join(import.meta.dirname, '../../apps/web');
const out = join(web, 'dist');

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(web, 'static'), out, { recursive: true });
await build({
  entryPoints: [join(web, 'src/main.ts')],
  outfile: join(out, 'app.js'),
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  sourcemap: true,
  legalComments: 'none',
});
