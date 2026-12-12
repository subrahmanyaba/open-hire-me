import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
    // beforeEach hooks drive the whole pipeline (onboard + source + match); give them the same head-room as tests
    // (cold module load + parallel files on a busy machine pushed them past the 10s default).
    hookTimeout: 30_000,
    // Tests always run infra-free (memory repositories + memory queue + mock LLM).
    env: {
      DATA_DRIVER: 'memory',
      QUEUE_DRIVER: 'memory',
      MOCK_LLM_MODE: 'true',
    },
  },
});
