import { afterEach, expect, it, vi } from 'vitest';
import { pool, withTransaction } from '../src/db/pool.js';

afterEach(() => vi.restoreAllMocks());
function mockClient() {
  const client = {
    query: vi.fn().mockResolvedValue({ rows: [] }),
    release: vi.fn(),
  };
  vi.spyOn(pool, 'connect').mockResolvedValue(client as unknown as never);
  return client;
}
it('commits and releases on success with isolation', async () => {
  const client = mockClient();
  await expect(
    withTransaction(async () => 42, { isolation: 'SERIALIZABLE' }),
  ).resolves.toBe(42);
  expect(client.query.mock.calls).toEqual([
    ['BEGIN ISOLATION LEVEL SERIALIZABLE'],
    ['COMMIT'],
  ]);
  expect(client.release).toHaveBeenCalledExactlyOnceWith(undefined);
});
it.each(['BEGIN', 'callback', 'COMMIT'])(
  'rolls back and releases after %s fails',
  async (stage) => {
    const client = mockClient();
    const failure = new Error('failure');
    client.query.mockImplementation(async (sql: string) => {
      if (sql === stage) throw failure;
    });
    await expect(
      withTransaction(async () => {
        if (stage === 'callback') throw failure;
      }),
    ).rejects.toBe(failure);
    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledExactlyOnceWith(undefined);
  },
);
it('discards a client after rollback fails and preserves the original error', async () => {
  const client = mockClient();
  const failure = new Error('original');
  const rollback = new Error('rollback');
  client.query.mockImplementation(async (sql: string) => {
    if (sql === 'ROLLBACK') throw rollback;
  });
  await expect(
    withTransaction(async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(client.release).toHaveBeenCalledExactlyOnceWith(rollback);
});
