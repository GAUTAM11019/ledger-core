import { randomUUID } from 'node:crypto';
import express from 'express';
import { pinoHttp } from 'pino-http';
import { logger } from './logger.js';
import { NotFoundError } from './errors.js';
import { errorHandler } from './middleware/error-handler.js';
import { healthRouter } from './routes/health.routes.js';
import { accountsRouter } from './routes/accounts.routes.js';
import { walletsRouter } from './routes/wallets.routes.js';
import { transfersRouter } from './routes/transfers.routes.js';
import { adminRouter } from './routes/admin.routes.js';

export function createApp() {
  const app = express();
  app.use(
    pinoHttp({
      logger,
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
  app.use(express.json());
  app.use(healthRouter);
  app.use(accountsRouter);
  app.use(walletsRouter);
  app.use(transfersRouter);
  app.use(adminRouter);
  app.use((_req, _res, next) => next(new NotFoundError('Route not found')));
  app.use(errorHandler);
  return app;
}
