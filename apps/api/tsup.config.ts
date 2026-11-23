import { defineConfig } from 'tsup';

// Production bundle: workspace packages are compiled in; npm dependencies stay external
// (installed into the image with `pnpm deploy --prod`).
export default defineConfig({
  entry: {
    server: 'src/server.ts',
    worker: 'src/worker.ts',
    'rotate-credentials': 'src/scripts/rotate-credentials.ts',
  },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  clean: true,
  sourcemap: true,
  noExternal: ['@october/shared', '@october/providers'],
});
