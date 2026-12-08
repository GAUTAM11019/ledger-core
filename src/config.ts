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
  return { ...values, ADMIN_API_KEY_HASH: ADMIN_API_KEY };
}

export const config = loadConfig(process.env);
