import { randomUUID } from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import { logger } from './logger.js';
import { AppError, NotFoundError } from './errors.js';
import { errorHandler } from './middleware/error-handler.js';
import { healthRouter } from './routes/health.routes.js';
import { accountsRouter } from './routes/accounts.routes.js';
import { walletsRouter } from './routes/wallets.routes.js';
import { createTransfersRouter } from './routes/transfers.routes.js';
import {
  createRateLimits,
  rateLimitDefaults,
  type RateLimitConfig,
} from './middleware/rate-limits.js';
import { adminRouter } from './routes/admin.routes.js';
import { docsRouter } from './routes/docs.routes.js';

export function createApp(
  options: { logger?: Logger; rateLimits?: Partial<RateLimitConfig> } = {},
) {
  const app = express();
  const limits = createRateLimits({
    ...rateLimitDefaults,
    ...options.rateLimits,
  });
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    pinoHttp({
      logger: options.logger ?? logger,
      genReqId(req, res) {
        const incoming = req.headers['x-request-id'];
        const id =
          (Array.isArray(incoming) ? incoming[0] : incoming) || randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      // Allowlist logged request metadata; never serialize arbitrary headers or URLs containing keys.
      serializers: {
        req: (req: { id: string; method: string }) => ({
          id: req.id,
          method: req.method,
        }),
      },
    }),
  );
  app.use(limits.global);
  app.post('/v1/accounts', limits.accounts);
  app.use((req, _res, next) => {
    if (
      req.method === 'POST' &&
      !/^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)(?:\s*;|$)/i.test(
        req.headers['content-type'] ?? '',
      )
    ) {
      next(
        new AppError(
          415,
          'UNSUPPORTED_MEDIA_TYPE',
          'POST requests require application/json',
        ),
      );
      return;
    }
    next();
  });
  app.use(
    express.json({
      limit: '10kb',
      type: ['application/json', 'application/*+json'],
    }),
  );
  app.use(healthRouter);
  app.use(docsRouter);
  app.use(accountsRouter);
  app.use(walletsRouter);
  app.use(createTransfersRouter(limits.money));
  app.use(adminRouter);
  app.use((_req, _res, next) => next(new NotFoundError('Route not found')));
  app.use(errorHandler);
  return app;
}
