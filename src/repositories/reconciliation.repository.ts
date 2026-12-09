import type { PoolClient } from 'pg';

export async function reconciliationSummary(client: PoolClient) {
  const result = await client.query<{
    checked_at: Date;
    global_sum: string;
    wallets: string;
    transfers: string;
    entries: string;
  }>(`SELECT transaction_timestamp() AS checked_at,
       totals.global_sum, totals.entries,
       (SELECT COUNT(*)::text FROM wallets) AS wallets,
       (SELECT COUNT(*)::text FROM transfers) AS transfers
     FROM (SELECT COALESCE(SUM(amount_minor), 0)::text AS global_sum,
                  COUNT(*)::text AS entries FROM ledger_entries) totals`);
  return result.rows[0]!;
}

export async function findUnbalancedTransfers(client: PoolClient) {
  return (
    await client.query<{ transfer_id: string }>(
      `SELECT transfer_id FROM ledger_entries GROUP BY transfer_id
     HAVING SUM(amount_minor) <> 0 ORDER BY transfer_id`,
    )
  ).rows;
}

export async function findWalletBalanceMismatches(client: PoolClient) {
  return (
    await client.query<{
      wallet_id: string;
      cached_balance: string;
      computed_balance: string;
    }>(
      `SELECT w.id AS wallet_id, w.balance_minor::text AS cached_balance,
            COALESCE(t.balance, 0)::text AS computed_balance
     FROM wallets w LEFT JOIN (
       SELECT wallet_id, SUM(amount_minor) AS balance FROM ledger_entries GROUP BY wallet_id
     ) t ON t.wallet_id = w.id
     WHERE w.balance_minor <> COALESCE(t.balance, 0)
     ORDER BY w.id`,
    )
  ).rows;
}

export async function findTransfersWithoutEntries(client: PoolClient) {
  return (
    await client.query<{ id: string }>(
      `SELECT t.id FROM transfers t WHERE NOT EXISTS (
       SELECT 1 FROM ledger_entries e WHERE e.transfer_id = t.id
     ) ORDER BY t.id`,
    )
  ).rows;
}
