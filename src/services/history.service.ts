import { NotFoundError, UnprocessableError } from '../errors.js';
import { findAccountWallet } from '../repositories/wallets.repository.js';
import {
  findEntries,
  findTransfers,
} from '../repositories/history.repository.js';
import {
  page,
  type EntriesQuery,
  type TransfersQuery,
} from '../validation/pagination.js';
import { serializeTransfer } from './transferService.js';

export async function walletEntries(
  accountId: string,
  walletId: string,
  filters: EntriesQuery,
) {
  if (!(await findAccountWallet(accountId, walletId)))
    throw new NotFoundError('Wallet not found');
  const result = page(
    await findEntries(walletId, filters),
    filters.limit,
    (entry) => entry.id,
  );
  return {
    ...result,
    data: result.data.map((entry) => {
      const amount = BigInt(entry.amount_minor);
      if (
        amount < BigInt(Number.MIN_SAFE_INTEGER) ||
        amount > BigInt(Number.MAX_SAFE_INTEGER)
      )
        throw new UnprocessableError(
          'Entry amount exceeds the supported JSON integer range',
        );
      return { ...entry, amount_minor: Number(amount) };
    }),
  };
}
export async function accountTransfers(
  accountId: string,
  filters: TransfersQuery,
) {
  if (
    filters.walletId &&
    !(await findAccountWallet(accountId, filters.walletId))
  )
    throw new NotFoundError('Wallet not found');
  const result = page(
    await findTransfers(accountId, filters),
    filters.limit,
    (row) => row.seq,
  );
  return { ...result, data: result.data.map(serializeTransfer) };
}
