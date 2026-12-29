import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = join(__dirname, 'dist');
mkdirSync(distDir, { recursive: true });

await build({
  entryPoints: [join(__dirname, 'sdk-vendor-entry.mjs')],
  outfile: join(distDir, 'mcp-sdk.bundle.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  minify: true,
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});

await build({
  entryPoints: [join(__dirname, 'bridge-client.mjs')],
  outfile: join(distDir, 'bridge.iife.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify: true,
});

console.log('Built mcp/dist/mcp-sdk.bundle.mjs and mcp/dist/bridge.iife.js');
