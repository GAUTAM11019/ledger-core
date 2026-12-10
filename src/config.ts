import 'dotenv/config';
import { createHash } from 'node:crypto';
import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.url().refine((url) => /^postgres(?:ql)?:\/\//.test(url)),
  ADMIN_API_KEY: z
    .string()
    .min(1)
    .transform((key) => createHash('sha256').update(key).digest('hex')),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  RATE_LIMIT_ENABLED: z.enum(['true', 'false']).optional(),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  RATE_LIMIT_WINDOW_MS: z.coerce
    .number()
    .int()
    .min(1)
    .max(2147483647)
    .default(60000),
  RATE_LIMIT_GLOBAL_MAX: z.coerce.number().int().positive().default(300),
  RATE_LIMIT_ACCOUNTS_MAX: z.coerce.number().int().positive().default(10),
  RATE_LIMIT_MONEY_MAX: z.coerce.number().int().positive().default(60),
});

export function loadConfig(env: NodeJS.ProcessEnv) {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Report field names only: configuration values may contain secrets.
    throw new Error(
      `Invalid configuration: ${result.error.issues.map((issue) => issue.path.join('.')).join(', ')}`,
    );
  }
  const { ADMIN_API_KEY, ...values } = result.data;
  return {
    ...values,
    ADMIN_API_KEY_HASH: ADMIN_API_KEY,
    RATE_LIMIT_ENABLED:
      values.RATE_LIMIT_ENABLED === undefined
        ? values.NODE_ENV !== 'test'
        : values.RATE_LIMIT_ENABLED === 'true',
  };
}

export const config = loadConfig(process.env);
