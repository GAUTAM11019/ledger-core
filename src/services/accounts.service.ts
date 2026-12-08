import { createHash, randomBytes } from 'node:crypto';
import { withTransaction } from '../db/pool.js';
import { ConflictError } from '../errors.js';
import { insertAccount } from '../repositories/accounts.repository.js';
import { insertApiKey } from '../repositories/api-keys.repository.js';
import { insertUserWallet } from '../repositories/wallets.repository.js';
import { serializeWallet } from './wallets.service.js';

export async function createAccount(input: { name: string; email: string }) {
  const apiKey = `lk_${randomBytes(32).toString('base64url')}`;
  const hash = createHash('sha256').update(apiKey).digest('hex');
  try {
    return await withTransaction(async (client) => {
      const account = await insertAccount(client, input.name, input.email);
      const wallet = await insertUserWallet(client, account.id);
      await insertApiKey(client, account.id, hash, apiKey.slice(0, 8));
      return { account, wallet: serializeWallet(wallet), apiKey };
    });
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === '23505' &&
      'constraint' in error &&
      error.constraint === 'accounts_email_key'
    ) {
      throw new ConflictError('An account with this email already exists');
    }
    throw error;
  }
}
