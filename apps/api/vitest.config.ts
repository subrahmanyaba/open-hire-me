import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
    // Tests always run infra-free (memory repositories + memory queue + mock LLM).
    env: {
      DATA_DRIVER: 'memory',
      QUEUE_DRIVER: 'memory',
      MOCK_LLM_MODE: 'true',
    },
  },
});
