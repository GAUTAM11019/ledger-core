import { createHash, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { UnauthorizedError } from '../errors.js';
import { findActiveApiKey } from '../repositories/api-keys.repository.js';
import type { Auth } from '../types/auth.js';

const adminDigest = Buffer.from(config.ADMIN_API_KEY_HASH, 'hex');

export async function authenticateKey(key: string): Promise<Auth> {
  const digest = createHash('sha256').update(key).digest();
  // Both inputs are SHA-256 digests of exactly 32 bytes, regardless of key length.
  if (timingSafeEqual(digest, adminDigest)) return { role: 'admin' };
  const storedKey = await findActiveApiKey(digest.toString('hex'));
  if (!storedKey) throw new UnauthorizedError('Invalid API key');
  return { accountId: storedKey.account_id, keyId: storedKey.id };
}
