import { withTransaction } from '../db/pool.js';
import {
  reconciliationSummary,
  findUnbalancedTransfers,
  findWalletBalanceMismatches,
  findTransfersWithoutEntries,
} from '../repositories/reconciliation.repository.js';

export async function reconcile() {
  // The first SELECT establishes one MVCC snapshot for every subsequent check.
  // READ ONLY is enforced by PostgreSQL; reconciliation never repairs data.
  return withTransaction(
    async (client) => {
      const summary = await reconciliationSummary(client);
      const unbalancedTransfers = (await findUnbalancedTransfers(client)).map(
        (row) => row.transfer_id,
      );
      const walletBalanceMismatches = (
        await findWalletBalanceMismatches(client)
      ).map((row) => ({
        walletId: row.wallet_id,
        cachedBalance: BigInt(row.cached_balance),
        computedBalance: BigInt(row.computed_balance),
      }));
      const transfersWithoutEntries = (
        await findTransfersWithoutEntries(client)
      ).map((row) => row.id);
      const globalEntrySum = BigInt(summary.global_sum);
      const globalEntrySumIsZero = globalEntrySum === 0n;
      const healthy =
        globalEntrySumIsZero &&
        unbalancedTransfers.length === 0 &&
        walletBalanceMismatches.length === 0 &&
        transfersWithoutEntries.length === 0;
      return {
        status: healthy ? 'ok' : 'mismatch',
        checkedAt: summary.checked_at.toISOString(),
        checks: {
          globalEntrySumIsZero,
          globalEntrySum,
          unbalancedTransfers,
          walletBalanceMismatches,
          transfersWithoutEntries,
          counts: {
            wallets: BigInt(summary.wallets),
            transfers: BigInt(summary.transfers),
            entries: BigInt(summary.entries),
          },
        },
      };
    },
    { isolation: 'REPEATABLE READ', readOnly: true },
  );
}
