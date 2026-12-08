import { NotFoundError, UnprocessableError } from '../errors.js';
import {
  findAccountWallet,
  findAccountWallets,
  type WalletRow,
} from '../repositories/wallets.repository.js';

export function serializeWallet(wallet: WalletRow) {
  const balance = BigInt(wallet.balance_minor);
  // JSON numbers cannot exactly represent every PostgreSQL BIGINT. Never round money.
  if (
    balance > BigInt(Number.MAX_SAFE_INTEGER) ||
    balance < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    throw new UnprocessableError(
      'Wallet balance exceeds the supported JSON integer range',
    );
  }
  return { ...wallet, balance_minor: Number(balance) };
}

export async function listWallets(accountId: string) {
  return (await findAccountWallets(accountId)).map(serializeWallet);
}

export async function getWallet(accountId: string, walletId: string) {
  const wallet = await findAccountWallet(accountId, walletId);
  if (!wallet) throw new NotFoundError('Wallet not found');
  return serializeWallet(wallet);
}
