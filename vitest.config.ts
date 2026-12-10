import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    exclude: ['**/node_modules/**', '**/.git/**', '**/.verification/**'],
    globalSetup: ['./tests/db/global-setup.ts'],
    // Integration files share one database, including schema rollback tests.
    fileParallelism: false,
    env: {
      DATABASE_URL:
        'postgresql://ledgerly:ledgerly@localhost:5432/ledgerly_test',
      ADMIN_API_KEY: 'test-admin-key',
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      // Do not inherit enabled development limits from .env; limiter tests
      // explicitly opt in through createApp's per-instance configuration.
      RATE_LIMIT_ENABLED: 'false',
      DB_POOL_MAX: '20',
    },
  },
});
