import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

const workers = Math.trunc(Number(process.env.ID_TEST_WORKERS || availableParallelism()));

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'], testTimeout: 30000, hookTimeout: 60000,
    fileParallelism: true,
    maxWorkers: Math.min(4, Math.max(1, workers || 1)),
  },
});
