import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Worker-runtime tests are executed through @cloudflare/vitest-pool-workers
    // (see vitest.workers.config.ts). This config only collects non-worker
    // unit tests that must run in plain Node.
    environment: 'node',
    exclude: ['tests/workers/**', 'node_modules/**', 'apps/**'],
    passWithNoTests: true,
  },
  resolve: {
    alias: {
      '@': new URL('./src/', import.meta.url).pathname.replace(/^\//, ''),
    },
  },
});
