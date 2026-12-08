import { migrateTestDatabase } from './database.js';

export default async function setup() {
  await migrateTestDatabase('up');
}
