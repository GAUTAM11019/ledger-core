import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireAccount } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { getWallet, listWallets } from '../services/wallets.service.js';
import type { AccountAuth } from '../types/auth.js';
import {
  entriesQuerySchema,
  type EntriesQuery,
} from '../validation/pagination.js';
import { walletEntries } from '../services/history.service.js';

export const walletsRouter = Router();
walletsRouter.use('/v1/wallets', authenticate, requireAccount);
walletsRouter.get(
  '/v1/wallets/:id/entries',
  validate('params', z.object({ id: z.guid() })),
  validate('query', entriesQuerySchema),
  (req, res, next) => {
    void walletEntries(
      (req.auth as AccountAuth).accountId,
      String(req.params.id),
      req.query as unknown as EntriesQuery,
    )
      .then((result) => res.json(result))
      .catch(next);
  },
);
walletsRouter.get('/v1/wallets', (req, res, next) => {
  void listWallets((req.auth as AccountAuth).accountId)
    .then((wallets) => res.json({ wallets }))
    .catch(next);
});
walletsRouter.get(
  '/v1/wallets/:id',
  // PostgreSQL also accepts UUIDs without RFC version bits, such as EXTERNAL.
  validate('params', z.object({ id: z.guid() })),
  (req, res, next) => {
    void getWallet((req.auth as AccountAuth).accountId, String(req.params.id))
      .then((wallet) => res.json({ wallet }))
      .catch(next);
  },
);
