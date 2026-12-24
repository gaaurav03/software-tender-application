import { defineConfig } from 'vitest/config';

// Integration tests: real PostgreSQL and the real job queue, with the simulated WhatsApp provider.
// Run with `npm run test:integration` after `npm run db:up` and `npm run build`.
export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.itest.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    environment: 'node',
    globalSetup: ['./scripts/itest-setup.mjs'],
    env: {
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://tender:tender@localhost:5433/tender_finder_test',
      STORAGE_DIR: './var/test-storage',
      APP_NAME: 'tender-finder-itest',
    },
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
