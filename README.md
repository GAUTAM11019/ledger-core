# Ledgerly

Node 20, Express and PostgreSQL 16 ledger API using raw SQL.

## Development

Copy `.env.example` to `.env` and set `ADMIN_API_KEY`. Run `npm install`,
`docker compose up -d --wait`, `npm run migrate:up`, then `npm run dev`.
Run `npm run typecheck`, `npm run lint`, and `npm test` to verify changes.
Tests migrate and reset the dedicated `ledgerly_test` database; its Docker
database role must permit the test-only replication-role override.

## Money operations

All amounts are positive safe JSON integers in paise, with INR as the currency.
Send `Authorization: Bearer <key>` and an `Idempotency-Key` of 8–64 characters.

- `POST /v1/transfers`: `{ fromWalletId, toWalletId, amountMinor, description? }`.
  Requires an account key owning the sender; both wallets must be user wallets.
- `POST /v1/deposits`: `{ walletId, amountMinor }`. Admin only, EXTERNAL to user.
- `POST /v1/withdrawals`: `{ walletId, amountMinor }`. Admin only, user to EXTERNAL.
  User wallets cannot spend more than their balance.

Success returns `201` with `{ transfer }`. An identical retry returns the same
stored transfer with `200` and `Idempotent-Replay: true`, without moving money
again. Reusing a committed key for different semantics returns `422` with
`IDEMPOTENCY_KEY_REUSED`. Keys are scoped per account; all admin operations
share one separate namespace. UUID casing and JSON property order do not change
request semantics. Description text is preserved exactly.

Every posting uses one READ COMMITTED transaction: claim the key, lock wallets
in ascending UUID order, insert balanced ledger entries, and update cached
balances. Wallet foreign-key checks on transfers are deferred until commit to
avoid taking reference locks before the ordered wallet locks.

**Failures do not reserve idempotency keys.** Validation or insufficient-funds
failures roll back the entire transaction, including its pending transfer.
A retry with the same key after a failure is allowed to execute again, for
example after funding the sender. Only committed requests are replayed.

Money is computed using BigInt and stored as BIGINT. Transfer `amount_minor`
is a safe JSON integer; the BIGINT sequence cursor `seq` is a string. Wallet
reads reject balances outside the exact JSON integer range rather than round.

## Reversals and transfer reads

`POST /v1/transfers/:id/reverse` requires `Idempotency-Key` and no body (or `{}`).
Admins may reverse completed transfers, deposits and withdrawals. Account callers
may reverse an ordinary transfer only when they own its original recipient wallet.
This lets recipients refund senders while keeping funding corrections admin-only.
Unrelated callers receive 404; a sender who is not the recipient receives 403.

A reversal appends a new transfer and two compensating entries, without changing
the original records. Its `reverses_transfer_id` identifies the original.
Reversing a reversal returns 409. A second reversal under a new key returns
409 `ALREADY_REVERSED`; an identical retry under the original key still replays
with 200 and `Idempotent-Replay: true`.

Reversals never create negative user balances. If the wallet being debited has
insufficient funds, the request returns 422 `INSUFFICIENT_FUNDS` and rolls back;
the same key may be retried after funding that wallet. System wallets may be negative.

`GET /v1/transfers/:id` is available to either wallet's owner or an admin and
returns `{ transfer }`, including `reversedBy` (the reversal UUID, or null).
Unrelated callers receive 404 to avoid revealing transfer existence.

## Paginated history

Both history endpoints return `{ data, nextCursor }`, newest first. `limit`
accepts 1–100 (default 25). Pass `nextCursor` unchanged as `cursor` for the next
page, keeping the same filters; null means no more matching rows. Invalid
cursors return 400. Cursors encode the last bigint ID as canonical base64url;
clients should treat them as opaque. Entry IDs and transfer sequence cursors
remain strings, so values beyond JavaScript's safe-integer range stay exact.

- `GET /v1/wallets/:id/entries`: requires the wallet owner's account key.
  Filters: `direction=debit|credit`, `from`, `to`. Negative amounts are debits;
  positive amounts are credits.
- `GET /v1/transfers`: requires an account key and includes incoming and outgoing
  transfers involving any owned wallet, including deposits, withdrawals and
  reversals. Transfers between two owned wallets occur only once.
  Filters: `type`, `walletId` (an owned wallet), `minAmountMinor`,
  `maxAmountMinor`, `from`, `to`. Amount bounds are inclusive nonnegative safe
  integers. Unowned wallet filters return 404.

Date bounds are inclusive and accept ISO dates or ISO timestamps with a timezone.
A date-only value means midnight UTC, including for `to`; use an explicit
timestamp when an end-of-day boundary is intended. Filters apply before limits.
Pagination uses strict `id < cursor` / `seq < cursor`, never OFFSET. New rows
inserted between page requests have higher keys and do not shift the remaining
pages; start again without a cursor to see them. This is not a cross-request
database snapshot: a transaction that allocated an ID earlier but commits later
can become visible during traversal.

Migration `1796688000003_add-history-indexes.sql` adds wallet ownership and
outgoing/incoming wallet-sequence indexes. The existing `(wallet_id, id DESC)`
index serves entry history. `tests/db/history-plans.test.ts` runs
`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` against the actual repository queries
with 500 user wallets, 10,000 transfers and 20,000 entries. It checks the
ownership, entry-history, and both transfer-direction indexes without changing
planner settings, for first pages and filtered cursor pages.

## Admin reconciliation

`GET /v1/admin/reconciliation` requires the admin Bearer key. All set-based
checks run in one PostgreSQL `REPEATABLE READ, READ ONLY` transaction, including
the counts. `checkedAt` is the database transaction timestamp. Reconciliation
does not repair or modify data, and drift returns HTTP 200 with `status: "mismatch"`.

The `checks` object contains `globalEntrySumIsZero` and the actual
`globalEntrySum`, `unbalancedTransfers` (UUIDs), `walletBalanceMismatches`
(`walletId`, `cachedBalance`, `computedBalance`), `transfersWithoutEntries`
(UUIDs), and `counts` (`wallets`, `transfers`, `entries`). Missing ledger entries
compute as zero for wallet balances. A transfer with no entries is listed
separately rather than treated as an unbalanced sum.

Balances, sums and counts are exact JSON integer literals, including drift
outside the safe JavaScript Number range. Consumers handling such values must
use a lossless JSON parser; ordinary `JSON.parse` may round them. This endpoint
uses exact integer serialization so large drift still returns a report rather
than failing or silently rounding.
