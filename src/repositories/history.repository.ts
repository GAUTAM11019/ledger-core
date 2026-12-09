import { pool } from '../db/pool.js';
import type { EntriesQuery, TransfersQuery } from '../validation/pagination.js';
import type { TransferRow } from './transfers.repository.js';

export type EntryRow = {
  id: string;
  transfer_id: string;
  wallet_id: string;
  amount_minor: string;
  created_at: Date;
};

export function entriesQuery(walletId: string, filters: EntriesQuery) {
  return {
    text: `SELECT id, transfer_id, wallet_id, amount_minor, created_at FROM ledger_entries
      WHERE wallet_id = $1 AND ($2::bigint IS NULL OR id < $2)
        AND ($3::timestamptz IS NULL OR created_at >= $3)
        AND ($4::timestamptz IS NULL OR created_at <= $4)
        AND ($5::text IS NULL OR ($5 = 'debit' AND amount_minor < 0) OR ($5 = 'credit' AND amount_minor > 0))
      ORDER BY id DESC LIMIT $6`,
    values: [
      walletId,
      filters.cursor ?? null,
      filters.from ?? null,
      filters.to ?? null,
      filters.direction ?? null,
      filters.limit + 1,
    ],
  };
}
export async function findEntries(walletId: string, filters: EntriesQuery) {
  return (await pool.query<EntryRow>(entriesQuery(walletId, filters))).rows;
}

export function ownedWalletsQuery(accountId: string, walletId?: string) {
  return {
    text: 'SELECT id FROM wallets WHERE account_id = $1 AND ($2::uuid IS NULL OR id = $2)',
    values: [accountId, walletId ?? null],
  };
}

export function transfersQuery(walletIds: string[], filters: TransfersQuery) {
  return {
    // Bind owned UUIDs directly so PostgreSQL can account for the heavily
    // skewed EXTERNAL wallet in its statistics. Bound each direction before
    // UNION; duplicate internal transfers occur only once in the merged page.
    text: `SELECT candidate.* FROM (
        (SELECT t.* FROM transfers t WHERE t.from_wallet_id = ANY($1::uuid[]) AND ($2::bigint IS NULL OR t.seq < $2)
          AND ($3::text IS NULL OR t.type = $3)
          AND ($4::bigint IS NULL OR t.amount_minor >= $4)
          AND ($5::bigint IS NULL OR t.amount_minor <= $5)
          AND ($6::timestamptz IS NULL OR t.created_at >= $6)
          AND ($7::timestamptz IS NULL OR t.created_at <= $7)
          ORDER BY t.seq DESC LIMIT $8)
        UNION
        (SELECT t.* FROM transfers t WHERE t.to_wallet_id = ANY($1::uuid[]) AND ($2::bigint IS NULL OR t.seq < $2)
          AND ($3::text IS NULL OR t.type = $3)
          AND ($4::bigint IS NULL OR t.amount_minor >= $4)
          AND ($5::bigint IS NULL OR t.amount_minor <= $5)
          AND ($6::timestamptz IS NULL OR t.created_at >= $6)
          AND ($7::timestamptz IS NULL OR t.created_at <= $7)
          ORDER BY t.seq DESC LIMIT $8)
      ) candidate
      ORDER BY candidate.seq DESC LIMIT $8`,
    values: [
      walletIds,
      filters.cursor ?? null,
      filters.type ?? null,
      filters.minAmountMinor ?? null,
      filters.maxAmountMinor ?? null,
      filters.from ?? null,
      filters.to ?? null,
      filters.limit + 1,
    ],
  };
}
export async function findTransfers(
  accountId: string,
  filters: TransfersQuery,
) {
  const wallets = await pool.query<{ id: string }>(
    ownedWalletsQuery(accountId, filters.walletId),
  );
  return (
    await pool.query<TransferRow>(
      transfersQuery(
        wallets.rows.map((wallet) => wallet.id),
        filters,
      ),
    )
  ).rows;
}
