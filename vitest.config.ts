import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globalSetup: ['./tests/db/global-setup.ts'],
    // Integration files share one database, including schema rollback tests.
    fileParallelism: false,
    env: {
      DATABASE_URL:
        'postgresql://ledgerly:ledgerly@localhost:5432/ledgerly_test',
      ADMIN_API_KEY: 'test-admin-key',
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
    },
  },
});
