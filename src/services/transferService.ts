import { createHash, randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { logger } from '../logger.js';
import { withTransaction, withSavepoint } from '../db/pool.js';
import type { Auth } from '../types/auth.js';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  InsufficientFundsError,
  NotFoundError,
  UnprocessableError,
} from '../errors.js';
import {
  findIdempotentTransfer,
  findTransfer,
  insertEntries,
  insertTransfer,
  lockWallets,
  updateBalances,
  type TransferRow,
} from '../repositories/transfers.repository.js';

export const EXTERNAL_WALLET_ID = '00000000-0000-0000-0000-000000000001';
export type TransferRequest = {
  fromWalletId: string;
  toWalletId: string;
  amountMinor: number;
  description?: string;
};
export type FundingRequest = { walletId: string; amountMinor: number };
export type MovementContext = { requestId: string; logger: Logger };

export function serializeTransfer(row: TransferRow) {
  const amount = BigInt(row.amount_minor);
  if (amount > BigInt(Number.MAX_SAFE_INTEGER))
    throw new UnprocessableError(
      'Transfer amount exceeds the supported JSON integer range',
    );
  // Keep the BIGINT cursor as a string; money is an exact, safe JSON integer.
  return {
    id: row.id,
    seq: row.seq,
    type: row.type,
    status: row.status,
    amount_minor: Number(amount),
    from_wallet_id: row.from_wallet_id,
    to_wallet_id: row.to_wallet_id,
    reverses_transfer_id: row.reverses_transfer_id,
    description: row.description,
    initiated_by_account_id: row.initiated_by_account_id,
    created_at: row.created_at,
  };
}

async function executeTransfer(
  type: TransferRow['type'],
  accountId: string | null,
  key: string,
  request: TransferRequest | { reversesTransferId: string },
  context: MovementContext = { requestId: randomUUID(), logger },
) {
  const started = performance.now();
  // Any validation or posting failure rolls back the pending transfer and its
  // idempotency claim. A retry with the same key may therefore execute again.
  const result = await withTransaction(
    async (client) => {
      let resolved: TransferRequest;
      let reversalId: string | undefined;
      if ('reversesTransferId' in request) {
        reversalId = request.reversesTransferId.toLowerCase();
        const original = await findTransfer(reversalId, client);
        if (
          !original ||
          (accountId !== null &&
            original.from_account_id !== accountId &&
            original.to_account_id !== accountId)
        ) {
          throw new NotFoundError('Transfer not found');
        }
        if (original.status !== 'completed' || original.type === 'reversal') {
          throw new ConflictError(
            'Only completed transfers, deposits and withdrawals can be reversed',
          );
        }
        // Policy: admins may reverse any eligible operation. Account callers
        // may refund ordinary transfers only if they own the original recipient
        // wallet. Deposits/withdrawals remain admin-only, including reversals.
        if (
          accountId !== null &&
          (original.type !== 'transfer' || original.to_account_id !== accountId)
        ) {
          throw new ForbiddenError(
            'Only the recipient of a transfer or an admin can reverse it',
          );
        }
        const originalAmount = serializeTransfer(original).amount_minor;
        resolved = {
          fromWalletId: original.to_wallet_id,
          toWalletId: original.from_wallet_id,
          amountMinor: originalAmount,
        };
      } else {
        resolved = request;
      }
      if (
        !Number.isSafeInteger(resolved.amountMinor) ||
        resolved.amountMinor <= 0
      )
        throw new UnprocessableError('Amount must be a positive safe integer');
      const from = resolved.fromWalletId.toLowerCase();
      const to = resolved.toWalletId.toLowerCase();
      if (from === to)
        throw new UnprocessableError(
          'Sender and receiver must be different wallets',
        );
      const description = resolved.description ?? null;
      const amount = BigInt(resolved.amountMinor);
      // Explicit property order, normalized UUIDs and absent description = null
      // give a canonical representation independent of HTTP JSON property order.
      const hash = createHash('sha256')
        .update(
          JSON.stringify({
            from,
            to,
            amount: resolved.amountMinor,
            description,
            ...(reversalId === undefined
              ? {}
              : { reversesTransferId: reversalId }),
          }),
        )
        .digest('hex');
      const insert = () =>
        insertTransfer(client, {
          type,
          accountId,
          key,
          hash,
          from,
          to,
          amount: amount.toString(),
          description,
          ...(reversalId === undefined
            ? {}
            : { reversesTransferId: reversalId }),
        });
      let pending: TransferRow | undefined;
      try {
        pending =
          reversalId === undefined
            ? await insert()
            : await withSavepoint(client, insert);
      } catch (error) {
        if (
          reversalId === undefined ||
          typeof error !== 'object' ||
          error === null ||
          !('code' in error) ||
          error.code !== '23505' ||
          !('constraint' in error) ||
          error.constraint !== 'transfers_reverses_transfer_id_key'
        )
          throw error;
        // The reversal UNIQUE constraint may win before the idempotency index
        // during a concurrent insert. The savepoint restores this transaction;
        // a fresh snapshot distinguishes a same-key replay from a second reversal.
        const existing = await findIdempotentTransfer(client, accountId, key);
        if (!existing)
          throw new AppError(
            409,
            'ALREADY_REVERSED',
            'Transfer has already been reversed',
          );
      }
      if (!pending) {
        // The unique-index INSERT waits for a concurrent claimant to commit or
        // roll back. Under READ COMMITTED this separate SELECT gets a fresh
        // snapshot, so a committed winner is visible and replay is race-safe.
        const existing = await findIdempotentTransfer(client, accountId, key);
        if (!existing)
          throw new Error('Idempotency conflict without a stored transfer');
        if (existing.request_hash !== hash || existing.type !== type) {
          throw new AppError(
            422,
            'IDEMPOTENCY_KEY_REUSED',
            'Idempotency key was already used for a different request',
          );
        }
        return { transfer: serializeTransfer(existing), replay: true };
      }

      const wallets = await lockWallets(client, [from, to]);
      const sender = wallets.find((wallet) => wallet.id === from);
      const receiver = wallets.find((wallet) => wallet.id === to);
      if (!sender || !receiver) throw new NotFoundError('Wallet not found');
      if (
        type === 'reversal' &&
        accountId !== null &&
        sender.account_id !== accountId
      )
        throw new ForbiddenError(
          'Only the recipient of a transfer or an admin can reverse it',
        );
      if (
        type === 'transfer' &&
        (sender.account_id !== accountId || sender.kind !== 'user')
      )
        throw new NotFoundError('Wallet not found');
      if (sender.currency !== receiver.currency)
        throw new UnprocessableError('Wallet currencies must match');
      if (
        (type === 'deposit' &&
          (sender.id !== EXTERNAL_WALLET_ID ||
            sender.kind !== 'system' ||
            receiver.kind !== 'user')) ||
        (type === 'withdrawal' &&
          (sender.kind !== 'user' ||
            receiver.id !== EXTERNAL_WALLET_ID ||
            receiver.kind !== 'system')) ||
        (type === 'transfer' && receiver.kind !== 'user')
      ) {
        throw new UnprocessableError('Invalid wallet kinds for this operation');
      }
      const senderBalance = BigInt(sender.balance_minor);
      const receiverBalance = BigInt(receiver.balance_minor);
      // Reversals follow the same funds policy: never create a negative user
      // balance. Failure rolls back the reversal and permits a funded retry.
      if (sender.kind === 'user' && senderBalance < amount)
        throw new InsufficientFundsError();
      // Guard PostgreSQL's signed BIGINT bounds using exact arithmetic.
      if (
        senderBalance - amount < -(1n << 63n) ||
        receiverBalance + amount > (1n << 63n) - 1n
      ) {
        throw new UnprocessableError(
          'Resulting wallet balance exceeds BIGINT range',
        );
      }
      await insertEntries(client, pending.id, from, to, amount.toString());
      await updateBalances(client, from, to, amount.toString());
      return { transfer: serializeTransfer(pending), replay: false };
    },
    { isolation: 'READ COMMITTED' },
  );
  // Emit only after COMMIT, once per new movement; retries and idempotent
  // replays do not generate extra money-movement events. No request/body secrets.
  if (!result.replay)
    context.logger.info(
      {
        event: 'money_movement',
        transferId: result.transfer.id,
        type: result.transfer.type,
        amount: result.transfer.amount_minor,
        from: result.transfer.from_wallet_id,
        to: result.transfer.to_wallet_id,
        requestId: context.requestId,
        durationMs: Math.round(performance.now() - started),
      },
      'Money movement committed',
    );
  return result;
}

export function transfer(
  accountId: string,
  key: string,
  input: TransferRequest,
  context?: MovementContext,
) {
  return executeTransfer('transfer', accountId, key, input, context);
}
export function deposit(
  key: string,
  input: FundingRequest,
  context?: MovementContext,
) {
  return executeTransfer(
    'deposit',
    null,
    key,
    {
      fromWalletId: EXTERNAL_WALLET_ID,
      toWalletId: input.walletId,
      amountMinor: input.amountMinor,
    },
    context,
  );
}
export function withdraw(
  key: string,
  input: FundingRequest,
  context?: MovementContext,
) {
  return executeTransfer(
    'withdrawal',
    null,
    key,
    {
      fromWalletId: input.walletId,
      toWalletId: EXTERNAL_WALLET_ID,
      amountMinor: input.amountMinor,
    },
    context,
  );
}

export function reverseTransfer(
  auth: Auth,
  key: string,
  id: string,
  context?: MovementContext,
) {
  return executeTransfer(
    'reversal',
    'accountId' in auth ? auth.accountId : null,
    key,
    { reversesTransferId: id },
    context,
  );
}

export async function getTransfer(auth: Auth, id: string) {
  const row = await findTransfer(id);
  if (
    !row ||
    ('accountId' in auth &&
      row.from_account_id !== auth.accountId &&
      row.to_account_id !== auth.accountId)
  ) {
    throw new NotFoundError('Transfer not found');
  }
  return { ...serializeTransfer(row), reversedBy: row.reversed_by };
}
