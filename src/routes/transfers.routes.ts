import { Router, type Response, type RequestHandler } from 'express';
import { z } from 'zod';
import {
  authenticate,
  requireAccount,
  requireAdmin,
} from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  deposit,
  transfer,
  withdraw,
  reverseTransfer,
  getTransfer,
  type TransferRequest,
  type FundingRequest,
} from '../services/transferService.js';
import type { AccountAuth, Auth } from '../types/auth.js';
import {
  transfersQuerySchema,
  type TransfersQuery,
} from '../validation/pagination.js';
import { accountTransfers } from '../services/history.service.js';

const amount = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const transferBody = z.strictObject({
  fromWalletId: z.guid(),
  toWalletId: z.guid(),
  amountMinor: amount,
  description: z.string().optional(),
});
const fundingBody = z.strictObject({ walletId: z.guid(), amountMinor: amount });
const idempotency = validate(
  'headers',
  z.object({ 'idempotency-key': z.string().min(8).max(64) }).passthrough(),
);

function respond(res: Response, result: Awaited<ReturnType<typeof transfer>>) {
  if (result.replay) res.setHeader('Idempotent-Replay', 'true');
  res.status(result.replay ? 200 : 201).json({ transfer: result.transfer });
}

export function createTransfersRouter(moneyLimit: RequestHandler) {
  const transfersRouter = Router();
  transfersRouter.get(
    '/v1/transfers',
    authenticate,
    requireAccount,
    validate('query', transfersQuerySchema),
    (req, res, next) => {
      void accountTransfers(
        (req.auth as AccountAuth).accountId,
        req.query as unknown as TransfersQuery,
      )
        .then((result) => res.json(result))
        .catch(next);
    },
  );
  const transferParams = validate('params', z.object({ id: z.guid() }));
  transfersRouter.post(
    '/v1/transfers/:id/reverse',
    authenticate,
    moneyLimit,
    idempotency,
    transferParams,
    validate('body', z.strictObject({}).optional()),
    (req, res, next) => {
      void reverseTransfer(
        req.auth as Auth,
        req.headers['idempotency-key'] as string,
        String(req.params.id),
        { requestId: String(req.id), logger: req.log },
      )
        .then((result) => respond(res, result))
        .catch(next);
    },
  );
  transfersRouter.get(
    '/v1/transfers/:id',
    authenticate,
    transferParams,
    (req, res, next) => {
      void getTransfer(req.auth as Auth, String(req.params.id))
        .then((result) => res.json({ transfer: result }))
        .catch(next);
    },
  );
  transfersRouter.post(
    '/v1/transfers',
    authenticate,
    requireAccount,
    moneyLimit,
    idempotency,
    validate('body', transferBody),
    (req, res, next) => {
      void transfer(
        (req.auth as AccountAuth).accountId,
        req.headers['idempotency-key'] as string,
        req.body as TransferRequest,
        { requestId: String(req.id), logger: req.log },
      )
        .then((result) => respond(res, result))
        .catch(next);
    },
  );
  transfersRouter.post(
    '/v1/deposits',
    authenticate,
    requireAdmin,
    moneyLimit,
    idempotency,
    validate('body', fundingBody),
    (req, res, next) => {
      void deposit(
        req.headers['idempotency-key'] as string,
        req.body as FundingRequest,
        { requestId: String(req.id), logger: req.log },
      )
        .then((result) => respond(res, result))
        .catch(next);
    },
  );
  transfersRouter.post(
    '/v1/withdrawals',
    authenticate,
    requireAdmin,
    moneyLimit,
    idempotency,
    validate('body', fundingBody),
    (req, res, next) => {
      void withdraw(
        req.headers['idempotency-key'] as string,
        req.body as FundingRequest,
        { requestId: String(req.id), logger: req.log },
      )
        .then((result) => respond(res, result))
        .catch(next);
    },
  );
  return transfersRouter;
}
