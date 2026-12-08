import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireAccount } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { getWallet, listWallets } from '../services/wallets.service.js';
import type { AccountAuth } from '../types/auth.js';

export const walletsRouter = Router();
walletsRouter.use('/v1/wallets', authenticate, requireAccount);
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
