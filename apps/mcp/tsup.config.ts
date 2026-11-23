import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  clean: true,
  // Self-contained: users can run `node dist/index.js` without installing anything else.
  noExternal: [/.*/],
  banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
});
