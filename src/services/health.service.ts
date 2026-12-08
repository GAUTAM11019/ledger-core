import { checkDatabase } from '../repositories/health.repository.js';

export async function getHealth() {
  await checkDatabase();
  return { status: 'ok' };
}
