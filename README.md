# Ledgerly

[![CI](https://github.com/GAUTAM11019/ledger-core/actions/workflows/ci.yml/badge.svg)](https://github.com/GAUTAM11019/ledger-core/actions/workflows/ci.yml)

Ledgerly is a double-entry ledger and wallet REST API for INR. Every money
movement creates an immutable transfer and balanced debit/credit entries.
It uses Node 20, strict TypeScript, Express, PostgreSQL 16, and parameterized
raw SQL through `pg`; there is no ORM.

## Quick start

Requirements: Node 20, npm, Docker with Compose. The walkthrough additionally
uses Bash, curl and jq (on Windows, use Git Bash or WSL).

```bash
git clone https://github.com/GAUTAM11019/ledger-core.git
cd ledger-core
npm ci
cp .env.example .env
# Edit .env: replace ADMIN_API_KEY with a long random secret.
docker compose up -d --wait
npm run migrate:up
npm run dev
```

PostgreSQL creates `ledgerly` and `ledgerly_test` on the first volume
initialization. The API listens on port 3000 by default. Docker's database
credentials are for local development. Keep `.env` out of version control.
For a compiled build, run `npm run build` followed by `npm start`.

In another terminal:

```bash
npm run typecheck
npm run lint
npm test
npm run test:concurrency:repeat
```

Tests migrate and reset **only `ledgerly_test`** using a privileged test helper;
never point them at production. Tests explicitly disable rate limits except
where the limiter itself is under test. The GitHub workflow uses Node 20 and a
PostgreSQL 16 service, then runs typecheck, lint, artifact validation, migrations,
the full suite, and the build.

## API documentation

- Open [Swagger UI](http://localhost:3000/docs) after starting the API.
- [openapi.yaml](openapi.yaml) is the OpenAPI 3.0.3 export, also served at
  `/openapi.yaml`; Swagger UI consumes `/docs/openapi.json`.
- Import [postman_collection.json](postman_collection.json) into Postman. Set
  `baseUrl` and `adminApiKey` locally, then run the requests in order. Signup
  scripts capture account keys/wallet IDs; the replay request retains the same
  key and body. Do not export populated credentials back into the repository.
- Edit `scripts/export-api.mjs` and run `npm run docs:export` to regenerate the
  spec and collection. Tests validate OpenAPI and CI detects stale exports.

## Architecture

```text
HTTP middleware (request ID, security, limits, auth, Zod)
  -> routes (HTTP inputs/status/headers)
    -> services (ownership, funds, idempotency, reversal policy)
      -> repositories (parameterized SQL)
        -> PostgreSQL (constraints, indexes, integrity triggers)
```

`src/app.ts` constructs the app without listening. `src/server.ts` owns listening
and shutdown. `src/db/pool.ts` owns transaction boundaries, retries and release.
Money services update the ledger and cached balances in the same transaction.
Authentication hashes keys; neither plaintext keys nor Authorization headers
are logged. Services emit money-movement events only after commit.

```mermaid
erDiagram
    accounts ||--o{ api_keys : authenticates
    accounts o|--o{ wallets : owns
    accounts o|--o{ transfers : initiates
    wallets ||--o{ transfers : sends
    wallets ||--o{ transfers : receives
    transfers ||--o{ ledger_entries : records
    wallets ||--o{ ledger_entries : posts
    transfers o|--o| transfers : reverses
    accounts {
        uuid id PK
        text name
        text email UK
        timestamptz created_at
    }
    api_keys {
        uuid id PK
        uuid account_id FK
        text key_hash UK
        text key_prefix
        timestamptz revoked_at
        timestamptz created_at
    }
    wallets {
        uuid id PK
        uuid account_id FK "nullable for system wallets"
        text name
        text kind
        char currency
        bigint balance_minor
        timestamptz created_at
    }
    transfers {
        uuid id PK
        bigint seq UK
        text type
        text status
        bigint amount_minor
        uuid from_wallet_id FK
        uuid to_wallet_id FK
        uuid reverses_transfer_id FK,UK
        text idempotency_key
        text request_hash
        uuid initiated_by_account_id FK
        text description
        timestamptz created_at
    }
    ledger_entries {
        bigint id PK
        uuid transfer_id FK
        uuid wallet_id FK
        bigint amount_minor
        timestamptz created_at
    }
```

## Curl walkthrough

With the API running, use the same `.env` file in a Bash terminal. Every POST
sends JSON. API keys are captured into local variables and returned only once.

```bash
set -a
. ./.env
set +a
BASE=http://localhost:3000
RUN=$(date +%s)

ALICE=$(curl --fail-with-body -sS "$BASE/v1/accounts" \
  -H 'Content-Type: application/json' \
  -d "{\"name\":\"Alice\",\"email\":\"alice.$RUN@example.com\"}")
BOB=$(curl --fail-with-body -sS "$BASE/v1/accounts" \
  -H 'Content-Type: application/json' \
  -d "{\"name\":\"Bob\",\"email\":\"bob.$RUN@example.com\"}")
ALICE_KEY=$(printf '%s' "$ALICE" | jq -r .apiKey)
BOB_KEY=$(printf '%s' "$BOB" | jq -r .apiKey)
ALICE_WALLET=$(printf '%s' "$ALICE" | jq -r .wallet.id)
BOB_WALLET=$(printf '%s' "$BOB" | jq -r .wallet.id)

# 1000 paise enters via EXTERNAL (admin only).
curl --fail-with-body -sS "$BASE/v1/deposits" \
  -H "Authorization: Bearer $ADMIN_API_KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: demo-deposit-$RUN" \
  -d "{\"walletId\":\"$ALICE_WALLET\",\"amountMinor\":1000}"

BODY=$(jq -n --arg from "$ALICE_WALLET" --arg to "$BOB_WALLET" \
  '{fromWalletId:$from,toWalletId:$to,amountMinor:100,description:"Lunch"}')
TRANSFER=$(curl --fail-with-body -sS "$BASE/v1/transfers" \
  -H "Authorization: Bearer $ALICE_KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: demo-transfer-$RUN" -d "$BODY")
TRANSFER_ID=$(printf '%s' "$TRANSFER" | jq -r .transfer.id)

# Same body and key: 200, Idempotent-Replay: true, no second movement.
curl --fail-with-body -sS -i "$BASE/v1/transfers" \
  -H "Authorization: Bearer $ALICE_KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: demo-transfer-$RUN" -d "$BODY"

# Bob is the original recipient and may refund the ordinary transfer.
curl --fail-with-body -sS "$BASE/v1/transfers/$TRANSFER_ID/reverse" \
  -H "Authorization: Bearer $BOB_KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: demo-reversal-$RUN" -d '{}'

curl --fail-with-body -sS "$BASE/v1/admin/reconciliation" \
  -H "Authorization: Bearer $ADMIN_API_KEY" | jq
```

The final report should be `ok`; Alice has 1000 paise, Bob has 0, and EXTERNAL
has -1000. Replays count as requests for rate limiting but do not add ledger rows.

## Design decisions

- **Integer money:** paise in PostgreSQL BIGINT; arithmetic uses BigInt. Inputs
  must be positive safe JSON integers. Identifier/cursor BIGINTs use strings.
  Ordinary money responses refuse unsafe conversion; reconciliation emits exact
  integer tokens and requires lossless parsing for exceptionally large drift.
- **Append-only ledger:** UPDATE, DELETE and TRUNCATE triggers protect transfers
  and entries. A deferred constraint trigger checks each transfer's entry sum at
  commit. Corrections append compensating entries; they never edit history.
- **Source of truth versus cache:** ledger entries define balances.
  `wallets.balance_minor` is a cache updated in the posting transaction.
  Reconciliation compares them in a consistent read-only snapshot, without repairs.
- **Idempotency:** a canonical semantic request hash and unique account/key
  indexes serialize competing claims. Admin uses a separate shared namespace.
  Identical committed retries replay; changed semantics return 422. Failed
  transactions roll back the claim, so the same key can execute after funding
  or another correction. No failed-response snapshot is retained.
- **Lock ordering:** all affected wallets are locked by ascending UUID in one
  query. Transfer wallet foreign keys are deferred so insert-before-lock cannot
  create KEY SHARE lock upgrades in the wrong order. Only confirmed serialization
  failures/deadlocks are retried, at most three times after the first attempt.
- **Reversals:** admin can reverse eligible transfers, deposits and withdrawals;
  an account can reverse an ordinary transfer only as its recipient. One reversal
  per original is enforced by UNIQUE. Reversals of reversals are rejected, and
  reversals never create negative user balances.
- **Deliberate exclusions:** no multi-currency or FX, authorization holds, or
  external payment rails. EXTERNAL is a bookkeeping counterparty; a deposit API
  call does not charge a card or confirm a bank payment. Limits are per-process,
  not distributed; keyset history is not a cross-request database snapshot.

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

## HTTP limits and failure handling

All POST requests, including bodyless reversals, must send `Content-Type:
application/json` (JSON media types ending in `+json` are also accepted).
Other or missing types return 415. JSON bodies are limited to 10kb; oversized
bodies return 413. Helmet sets security headers and `X-Powered-By` is disabled.

Rate limits use in-memory counters per application process. For the configured
window, the defaults are 300 requests per IP globally, 10 signup requests per IP,
and 60 money-endpoint requests per authenticated account. Multiple API keys for
one account share a bucket; admin money operations share a separate bucket.
All four money routes share these counters, including authenticated failures
and replay requests. Responses use the standard 429 error envelope and include
`Retry-After` in seconds. The app does not trust forwarded IP headers by default.

Configure `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_GLOBAL_MAX`,
`RATE_LIMIT_ACCOUNTS_MAX`, and `RATE_LIMIT_MONEY_MAX`. `RATE_LIMIT_ENABLED`
accepts `true`/`false`; when unset it defaults to false in tests and true
otherwise. These per-process counters reset on restart and are not shared
across multiple server instances.

Unhandled database uniqueness/check violations map to 409/422 without exposing
database error details. Transactions retry only SQLSTATE 40001 and 40P01,
up to three retries after the initial attempt, with small jittered backoff.
Each failed attempt rolls back and releases its connection before retrying;
exhaustion returns 503. Ambiguous network failures are never automatically retried.
Transaction callbacks must keep external side effects outside the transaction.

Each newly committed movement emits one info-level `money_movement` event with
`transferId`, `type`, `amount`, `from`, `to`, `requestId`, and `durationMs`.
Replays and rolled-back attempts emit no movement event. Request headers, API
keys, descriptions and raw error messages are excluded from these logs.
Unhandled rejections and uncaught exceptions emit a fatal category-only event,
stop accepting requests, close the database pool, and exit with status 1;
the shutdown deadline bounds cleanup to ten seconds.

## Concurrency verification

`npm run test:concurrency` runs seven real PostgreSQL/HTTP contention scenarios
against one listening test server. Tests use `DB_POOL_MAX=20` and verify twenty
distinct PostgreSQL backends; normal development defaults to ten connections.
Fixed PRNG seeds and explicit completion barriers make the workload reproducible
without sleeps, mocks or client-side request retries. The HTTP agent permits
300 concurrent sockets. Rate limits remain disabled in this test environment.

The suite covers 50-way overdraft contention, 30 identical idempotency requests,
changed-body key reuse, 100 opposing transfers, a 300-operation mixed workload
across five user wallets, 20 competing reversals, and raw ledger immutability.
Every scenario reconciles balances and checks conservation including EXTERNAL.
It also checks running balances derived from ledger order to ensure no committed
intermediate user balance was negative. Response bodies match for idempotent
replays; their HTTP statuses deliberately distinguish 201 creation from 200 replay.

Run `npm run test:concurrency:repeat` for five fresh Vitest runs in a fail-fast
loop. The database is reset between scenarios through the existing test-only
privileged helper; all posting and immutability assertions use the application
pool. Never run these tests against a production database.
