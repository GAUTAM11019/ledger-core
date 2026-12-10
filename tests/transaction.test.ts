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

it.each(['40001', '40P01'])(
  'retries %s up to three times with fresh released clients',
  async (code) => {
    const client = mockClient();
    const callback = vi
      .fn()
      .mockRejectedValueOnce({ code })
      .mockResolvedValue(42);
    await expect(
      withTransaction(callback, {
        isolation: 'REPEATABLE READ',
        readOnly: true,
      }),
    ).resolves.toBe(42);
    expect(client.query.mock.calls).toEqual([
      ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'],
      ['ROLLBACK'],
      ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'],
      ['COMMIT'],
    ]);
    expect(client.release).toHaveBeenCalledTimes(2);
    expect(pool.connect).toHaveBeenCalledTimes(2);
  },
);
it('returns 503 after the initial attempt and three failed retries', async () => {
  const client = mockClient();
  const callback = vi.fn().mockRejectedValue({ code: '40001' });
  await expect(withTransaction(callback)).rejects.toMatchObject({
    status: 503,
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(callback).toHaveBeenCalledTimes(4);
  expect(client.release).toHaveBeenCalledTimes(4);
});
it('retries a serialization failure at COMMIT but not an ambiguous connection error', async () => {
  const client = mockClient();
  client.query
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce({ code: '40001' });
  const callback = vi.fn().mockResolvedValue(42);
  await expect(withTransaction(callback)).resolves.toBe(42);
  expect(callback).toHaveBeenCalledTimes(2);
  client.query
    .mockReset()
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce({ code: 'ECONNRESET' });
  callback.mockClear();
  await expect(withTransaction(callback)).rejects.toMatchObject({
    code: 'ECONNRESET',
  });
  expect(callback).toHaveBeenCalledTimes(1);
});
