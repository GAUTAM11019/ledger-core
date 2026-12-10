import type { RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { config } from '../config.js';
import { AppError, UnauthorizedError } from '../errors.js';

export type RateLimitConfig = {
  enabled: boolean;
  windowMs: number;
  globalMax: number;
  accountsMax: number;
  moneyMax: number;
};
export const rateLimitDefaults: RateLimitConfig = {
  enabled: config.RATE_LIMIT_ENABLED,
  windowMs: config.RATE_LIMIT_WINDOW_MS,
  globalMax: config.RATE_LIMIT_GLOBAL_MAX,
  accountsMax: config.RATE_LIMIT_ACCOUNTS_MAX,
  moneyMax: config.RATE_LIMIT_MONEY_MAX,
};
export function createRateLimits(options: RateLimitConfig) {
  const bypass: RequestHandler = (_req, _res, next) => next();
  const build = (limit: number, account = false): RequestHandler => {
    if (!options.enabled) return bypass;
    return rateLimit({
      windowMs: options.windowMs,
      limit,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      // The default IP generator handles IPv6 subnets. Money routes use the
      // authenticated account, so rotating keys or changing IP cannot reset it.
      ...(account
        ? {
            keyGenerator: (req) => {
              if (!req.auth) throw new UnauthorizedError();
              return 'accountId' in req.auth
                ? `account:${req.auth.accountId}`
                : 'admin';
            },
          }
        : {}),
      handler: (_req, _res, next) => {
        // express-rate-limit sets Retry-After from its window reset time.
        next(new AppError(429, 'RATE_LIMIT_EXCEEDED', 'Too many requests'));
      },
    });
  };
  return {
    global: build(options.globalMax),
    accounts: build(options.accountsMax),
    money: build(options.moneyMax, true),
  };
}
