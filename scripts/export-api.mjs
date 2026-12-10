import { writeFileSync } from 'node:fs';
import { URL } from 'node:url';
import { stringify } from 'yaml';

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const object = (properties, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});
const uuid = { type: 'string', format: 'uuid' };
const timestamp = { type: 'string', format: 'date-time' };
const bigint = {
  type: 'string',
  pattern: '^[1-9][0-9]*$',
  description: 'Exact BIGINT identifier encoded as a decimal string.',
};
const money = {
  type: 'integer',
  minimum: 1,
  maximum: 9007199254740991,
  description: 'Integer paise; INR only.',
};
const exactInteger = {
  type: 'integer',
  description:
    'Exact JSON integer token; use a lossless JSON parser outside the JavaScript safe-integer range.',
};
const type = {
  type: 'string',
  enum: ['transfer', 'deposit', 'withdrawal', 'reversal'],
};
const nullable = (schema) => ({ ...schema, nullable: true });
const array = (items) => ({ type: 'array', items });
const requestId = {
  description: 'Echoed incoming X-Request-Id, or a generated UUID.',
  schema: { type: 'string' },
};
const envelope = (schema, description, example) => ({
  description,
  headers: { 'X-Request-Id': requestId },
  content: { 'application/json': { schema, ...(example ? { example } : {}) } },
});
const exampleError = (code, message) => ({
  error: { code, message, requestId: '086374a8-8d4e-47bd-a26b-456cc315c31d' },
});
const errorNames = {
  400: ['VALIDATION_ERROR', 'Request validation failed'],
  401: ['UNAUTHORIZED', 'Invalid API key'],
  403: ['FORBIDDEN', 'Admin access required'],
  404: ['NOT_FOUND', 'Wallet not found'],
  409: ['CONFLICT', 'Resource already exists'],
  413: ['PAYLOAD_TOO_LARGE', 'JSON body exceeds 10kb'],
  415: ['UNSUPPORTED_MEDIA_TYPE', 'POST requests require application/json'],
  422: ['UNPROCESSABLE', 'Request violates a data constraint'],
  429: ['RATE_LIMIT_EXCEEDED', 'Too many requests'],
  500: ['INTERNAL_ERROR', 'Internal server error'],
  503: [
    'SERVICE_UNAVAILABLE',
    'Transaction could not be completed; retry later',
  ],
};
const errors = Object.fromEntries(
  Object.entries(errorNames).map(([status, [code, message]]) => [
    status,
    envelope(ref('Error'), message, exampleError(code, message)),
  ]),
);
errors[429].headers['Retry-After'] = {
  description: 'Seconds until the rate-limit bucket resets.',
  schema: { type: 'integer', minimum: 1 },
};
errors[422].content['application/json'].examples = {
  insufficientFunds: {
    value: exampleError('INSUFFICIENT_FUNDS', 'Insufficient funds'),
  },
  reusedKey: {
    value: exampleError(
      'IDEMPOTENCY_KEY_REUSED',
      'Idempotency key was already used for a different request',
    ),
  },
  constraint: {
    value: exampleError('UNPROCESSABLE', 'Request violates a data constraint'),
  },
};
delete errors[422].content['application/json'].example;
errors[409].content['application/json'].examples = {
  duplicate: { value: exampleError('CONFLICT', 'Resource already exists') },
  reversed: {
    value: exampleError(
      'ALREADY_REVERSED',
      'Transfer has already been reversed',
    ),
  },
};
delete errors[409].content['application/json'].example;
const commonErrors = (...codes) =>
  Object.fromEntries(
    [...new Set([...codes, 429, 500, 503])].map((code) => [
      code,
      { $ref: `#/components/responses/Error${code}` },
    ]),
  );
const parameter = (name) => ({ $ref: `#/components/parameters/${name}` });
const body = (schema, example, required = true) => ({
  required,
  content: { 'application/json': { schema, ...(example ? { example } : {}) } },
});
const transferExample = {
  id: '7d6c96e2-48ab-4453-a23b-5aa772df1b75',
  seq: '42',
  type: 'transfer',
  status: 'completed',
  amount_minor: 100,
  from_wallet_id: '085b41d5-4597-4377-9632-f449e64615aa',
  to_wallet_id: '8f150054-962e-409b-81cd-ab9ba67af285',
  reverses_transfer_id: null,
  description: null,
  initiated_by_account_id: '96b8cf90-b99c-4902-a582-912e0962dcfe',
  created_at: '2026-12-10T00:00:00.000Z',
};
const moveResponses = () => {
  const replay = envelope(
    ref('TransferResponse'),
    'Identical committed request replayed; no new money movement.',
    { transfer: transferExample },
  );
  replay.headers['Idempotent-Replay'] = {
    schema: { type: 'string', enum: ['true'] },
    description: 'Present only on a replay.',
  };
  return {
    200: replay,
    201: envelope(ref('TransferResponse'), 'New committed movement.', {
      transfer: transferExample,
    }),
    ...commonErrors(400, 401, 403, 404, 409, 413, 415, 422),
  };
};
const operation = (
  operationId,
  summary,
  description,
  responses,
  extra = {},
) => ({
  operationId,
  summary,
  description,
  parameters: [parameter('RequestId')],
  responses,
  ...extra,
});
const paging = [
  parameter('Limit'),
  parameter('Cursor'),
  parameter('From'),
  parameter('To'),
];
const healthy = {
  status: 'ok',
  checkedAt: '2026-12-10T00:00:00.000Z',
  checks: {
    globalEntrySumIsZero: true,
    globalEntrySum: 0,
    unbalancedTransfers: [],
    walletBalanceMismatches: [],
    transfersWithoutEntries: [],
    counts: { wallets: 3, transfers: 1, entries: 2 },
  },
};
const spec = {
  openapi: '3.0.3',
  info: {
    title: 'Ledgerly API',
    version: '1.0.0',
    description:
      'Double-entry INR ledger and wallet API. Amounts are integer paise. POST requires JSON, including bodyless reversals; maximum body size 10kb. Account keys are returned once at signup. Admin uses ADMIN_API_KEY. Limits: global IP, stricter signup IP, and account-scoped money limits. Idempotency is scoped per account, with a shared separate admin namespace. Failed transactions do not reserve keys; retry after correcting the failure. Idempotent replays return the original transfer, 200 and Idempotent-Replay: true. All JSON API errors use Error. Documentation/static assets are outside that JSON contract.',
  },
  servers: [{ url: '/', description: 'This server' }],
  security: [{ bearerAuth: [] }],
  paths: {
    '/health': {
      get: operation(
        'health',
        'Database health',
        'Runs SELECT 1. Public.',
        {
          200: envelope(
            object({ status: { type: 'string', enum: ['ok'] } }),
            'Healthy.',
            { status: 'ok' },
          ),
          ...commonErrors(),
        },
        { security: [] },
      ),
    },
    '/v1/accounts': {
      post: operation(
        'createAccount',
        'Create account, wallet and API key',
        'Public. Atomically creates one account, one default user wallet, and one API key. Duplicate email returns 409. apiKey is returned once; only its SHA-256 hash and eight-character prefix are stored.',
        {
          201: envelope(
            ref('SignupResponse'),
            'Account created; Cache-Control: no-store.',
          ),
          ...commonErrors(400, 409, 413, 415),
        },
        {
          security: [],
          requestBody: body(ref('SignupRequest'), {
            name: 'Alice',
            email: 'alice@example.com',
          }),
        },
      ),
    },
    '/v1/wallets': {
      get: operation(
        'listWallets',
        'List owned wallets',
        'Account keys only. Admin keys return 403. Balance JSON numbers are safe integers; out-of-range balances return 422.',
        {
          200: envelope(
            object({ wallets: array(ref('Wallet')) }),
            'Owned wallets.',
          ),
          ...commonErrors(401, 403, 422),
        },
      ),
    },
    '/v1/wallets/{id}': {
      parameters: [parameter('Id')],
      get: operation(
        'getWallet',
        'Get owned wallet',
        'Account keys only. Missing or unowned wallets return the same 404.',
        {
          200: envelope(
            object({ wallet: ref('Wallet') }),
            'Wallet with cached balance.',
          ),
          ...commonErrors(400, 401, 403, 404, 422),
        },
      ),
    },
    '/v1/wallets/{id}/entries': {
      parameters: [parameter('Id')],
      get: operation(
        'walletEntries',
        'Page wallet ledger entries',
        'Account keys only; unowned wallet returns 404. Newest bigint id first; no OFFSET. Keep filters unchanged when following nextCursor. This is keyset traversal, not a cross-request snapshot.',
        {
          200: envelope(ref('EntryPage'), 'Page of signed ledger entries.'),
          ...commonErrors(400, 401, 403, 404, 422),
        },
        {
          parameters: [
            parameter('RequestId'),
            ...paging,
            {
              name: 'direction',
              in: 'query',
              schema: { type: 'string', enum: ['debit', 'credit'] },
            },
          ],
        },
      ),
    },
    '/v1/transfers': {
      get: operation(
        'listTransfers',
        'Page transfers involving owned wallets',
        'Account keys only. Includes incoming, outgoing and internal transfers once each; newest seq first. walletId must be owned, otherwise 404. Amount and date bounds are inclusive.',
        {
          200: envelope(ref('TransferPage'), 'Transfer page.'),
          ...commonErrors(400, 401, 403, 404, 422),
        },
        {
          parameters: [
            parameter('RequestId'),
            ...paging,
            { name: 'type', in: 'query', schema: type },
            { name: 'walletId', in: 'query', schema: uuid },
            ...['minAmountMinor', 'maxAmountMinor'].map((name) => ({
              name,
              in: 'query',
              schema: { ...money, minimum: 0 },
            })),
          ],
        },
      ),
      post: operation(
        'createTransfer',
        'Transfer between user wallets',
        'Account must own the sender; foreign sender returns 404. Funds, ledger entries and cache updates commit atomically. Changed-body key reuse returns 422 IDEMPOTENCY_KEY_REUSED. Failed-then-retry is allowed.',
        moveResponses(),
        {
          parameters: [parameter('RequestId'), parameter('IdempotencyKey')],
          requestBody: body(ref('TransferRequest'), {
            fromWalletId: transferExample.from_wallet_id,
            toWalletId: transferExample.to_wallet_id,
            amountMinor: 100,
            description: 'Lunch',
          }),
        },
      ),
    },
    '/v1/transfers/{id}': {
      parameters: [parameter('Id')],
      get: operation(
        'getTransfer',
        'Get a transfer and reversal reference',
        'Either wallet owner or admin. Other callers and unknown IDs return 404.',
        {
          200: envelope(
            object({ transfer: ref('TransferDetails') }),
            'Transfer with reversedBy (UUID or null).',
          ),
          ...commonErrors(400, 401, 404, 422),
        },
      ),
    },
    '/v1/transfers/{id}/reverse': {
      parameters: [parameter('Id')],
      post: operation(
        'reverseTransfer',
        'Append a compensating reversal',
        'Admins may reverse completed transfers, deposits or withdrawals. Account callers may reverse ordinary transfers only if they own the original recipient wallet. Sender-only callers receive 403; unrelated callers receive 404. Reversing a reversal returns 409. A second reversal under a different key returns 409 ALREADY_REVERSED. User wallets must have funds; reversals never make user balances negative. JSON Content-Type is mandatory even when the body is omitted.',
        moveResponses(),
        {
          parameters: [parameter('RequestId'), parameter('IdempotencyKey')],
          requestBody: body(object({}), {}, false),
        },
      ),
    },
    '/v1/deposits': {
      post: operation(
        'deposit',
        'Deposit from EXTERNAL',
        'Admin only. Moves funds from the fixed EXTERNAL system wallet to a user wallet.',
        moveResponses(),
        {
          parameters: [parameter('RequestId'), parameter('IdempotencyKey')],
          requestBody: body(ref('FundingRequest'), {
            walletId: transferExample.to_wallet_id,
            amountMinor: 1000,
          }),
        },
      ),
    },
    '/v1/withdrawals': {
      post: operation(
        'withdraw',
        'Withdraw to EXTERNAL',
        'Admin only. Debits a funded user wallet and credits EXTERNAL.',
        moveResponses(),
        {
          parameters: [parameter('RequestId'), parameter('IdempotencyKey')],
          requestBody: body(ref('FundingRequest'), {
            walletId: transferExample.to_wallet_id,
            amountMinor: 100,
          }),
        },
      ),
    },
    '/v1/admin/reconciliation': {
      get: operation(
        'reconcile',
        'Read-only reconciliation snapshot',
        'Admin only. All checks use one REPEATABLE READ, READ ONLY transaction. Drift returns 200 with status mismatch; no repairs occur. Exact JSON integer tokens may exceed JavaScript safe integers; consumers must use lossless parsing.',
        {
          200: {
            ...envelope(
              ref('Reconciliation'),
              'Consistent snapshot; ok or mismatch.',
            ),
            content: {
              'application/json': {
                schema: ref('Reconciliation'),
                examples: {
                  healthy: { value: healthy },
                  drift: {
                    value: {
                      ...healthy,
                      status: 'mismatch',
                      checks: {
                        ...healthy.checks,
                        walletBalanceMismatches: [
                          {
                            walletId: transferExample.to_wallet_id,
                            cachedBalance: 1037,
                            computedBalance: 1000,
                          },
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
          ...commonErrors(401, 403),
        },
      ),
    },
    '/docs': {
      get: operation(
        'docs',
        'Swagger UI',
        'Public interactive documentation. Static assets are served under /docs/.',
        {
          200: {
            description: 'Swagger UI HTML.',
            content: { 'text/html': { schema: { type: 'string' } } },
          },
          ...commonErrors(),
        },
        { security: [] },
      ),
    },
    '/openapi.yaml': {
      get: operation(
        'openapiYaml',
        'Download OpenAPI YAML',
        'Public specification.',
        {
          200: {
            description: 'OpenAPI 3 specification.',
            content: { 'application/yaml': { schema: { type: 'string' } } },
          },
          ...commonErrors(),
        },
        { security: [] },
      ),
    },
    '/docs/openapi.json': {
      get: operation(
        'openapiJson',
        'OpenAPI JSON for Swagger UI',
        'Public JSON rendering of openapi.yaml.',
        {
          200: {
            description: 'OpenAPI document.',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
          ...commonErrors(),
        },
        { security: [] },
      ),
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'API key',
        description:
          'Use the signup apiKey for account routes or ADMIN_API_KEY for admin routes; never send both.',
      },
    },
    parameters: {
      RequestId: {
        name: 'X-Request-Id',
        in: 'header',
        required: false,
        schema: { type: 'string' },
        description:
          'Optional correlation ID; echoed in response headers and errors.',
      },
      Id: { name: 'id', in: 'path', required: true, schema: uuid },
      IdempotencyKey: {
        name: 'Idempotency-Key',
        in: 'header',
        required: true,
        schema: { type: 'string', minLength: 8, maxLength: 64 },
        description:
          'Reuse for identical retries. Only committed operations reserve a key.',
        example: 'transfer-demo-0001',
      },
      Limit: {
        name: 'limit',
        in: 'query',
        schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
      },
      Cursor: {
        name: 'cursor',
        in: 'query',
        schema: { type: 'string', maxLength: 26, pattern: '^[A-Za-z0-9_-]+$' },
        description:
          'Opaque canonical base64url of the last positive bigint id/seq. Invalid/noncanonical/out-of-range cursors return 400.',
        example: 'NDI',
      },
      ...Object.fromEntries(
        ['From', 'To'].map((name) => [
          name,
          {
            name: name.toLowerCase(),
            in: 'query',
            schema: { type: 'string' },
            description:
              'Inclusive ISO date or timestamp with timezone. A date-only value means midnight UTC; from must not exceed to.',
            example: '2026-12-10T00:00:00Z',
          },
        ]),
      ),
    },
    responses: Object.fromEntries(
      Object.entries(errors).map(([code, response]) => [
        `Error${code}`,
        response,
      ]),
    ),
    schemas: {
      Error: object({
        error: object(
          {
            code: { type: 'string' },
            message: { type: 'string' },
            details: {
              description: 'Optional structured validation details.',
              nullable: true,
            },
            requestId: { type: 'string' },
          },
          ['code', 'message', 'requestId'],
        ),
      }),
      Account: object({
        id: uuid,
        name: { type: 'string' },
        email: { type: 'string', format: 'email' },
        created_at: timestamp,
      }),
      Wallet: object({
        id: uuid,
        account_id: nullable(uuid),
        name: nullable({ type: 'string' }),
        kind: { type: 'string', enum: ['user', 'system'] },
        currency: { type: 'string', enum: ['INR'] },
        balance_minor: {
          type: 'integer',
          minimum: -9007199254740991,
          maximum: 9007199254740991,
        },
        created_at: timestamp,
      }),
      SignupRequest: object({
        name: {
          type: 'string',
          minLength: 1,
          description: 'Trimmed; must not be blank.',
        },
        email: { type: 'string', format: 'email' },
      }),
      SignupResponse: object({
        account: ref('Account'),
        wallet: ref('Wallet'),
        apiKey: {
          type: 'string',
          pattern: '^lk_[A-Za-z0-9_-]{43}$',
          description: 'Returned once; 32 random bytes in base64url after lk_.',
        },
      }),
      TransferRequest: object(
        {
          fromWalletId: uuid,
          toWalletId: uuid,
          amountMinor: money,
          description: { type: 'string' },
        },
        ['fromWalletId', 'toWalletId', 'amountMinor'],
      ),
      FundingRequest: object({ walletId: uuid, amountMinor: money }),
      Transfer: object({
        id: uuid,
        seq: bigint,
        type,
        status: { type: 'string', enum: ['completed'] },
        amount_minor: money,
        from_wallet_id: uuid,
        to_wallet_id: uuid,
        reverses_transfer_id: nullable(uuid),
        description: nullable({ type: 'string' }),
        initiated_by_account_id: nullable(uuid),
        created_at: timestamp,
      }),
      TransferResponse: object({ transfer: ref('Transfer') }),
      Entry: object({
        id: bigint,
        transfer_id: uuid,
        wallet_id: uuid,
        amount_minor: {
          type: 'integer',
          minimum: -9007199254740991,
          maximum: 9007199254740991,
          not: { enum: [0] },
        },
        created_at: timestamp,
      }),
      EntryPage: object({
        data: array(ref('Entry')),
        nextCursor: nullable({ type: 'string' }),
      }),
      TransferPage: object({
        data: array(ref('Transfer')),
        nextCursor: nullable({ type: 'string' }),
      }),
      Reconciliation: object({
        status: { type: 'string', enum: ['ok', 'mismatch'] },
        checkedAt: timestamp,
        checks: object({
          globalEntrySumIsZero: { type: 'boolean' },
          globalEntrySum: exactInteger,
          unbalancedTransfers: array(uuid),
          walletBalanceMismatches: array(
            object({
              walletId: uuid,
              cachedBalance: exactInteger,
              computedBalance: exactInteger,
            }),
          ),
          transfersWithoutEntries: array(uuid),
          counts: object({
            wallets: { ...exactInteger, minimum: 0 },
            transfers: { ...exactInteger, minimum: 0 },
            entries: { ...exactInteger, minimum: 0 },
          }),
        }),
      }),
    },
  },
};
spec.components.schemas.TransferDetails = object({
  ...spec.components.schemas.Transfer.properties,
  reversedBy: nullable(uuid),
});
for (const [path, movementType] of [
  ['/v1/deposits', 'deposit'],
  ['/v1/withdrawals', 'withdrawal'],
  ['/v1/transfers/{id}/reverse', 'reversal'],
]) {
  const example = { ...transferExample, type: movementType };
  if (movementType === 'deposit') {
    example.from_wallet_id = '00000000-0000-0000-0000-000000000001';
    example.initiated_by_account_id = null;
  } else if (movementType === 'withdrawal') {
    example.to_wallet_id = '00000000-0000-0000-0000-000000000001';
    example.initiated_by_account_id = null;
  } else {
    example.id = '7e233014-eb61-4272-b383-88e0065bc24d';
    example.reverses_transfer_id = transferExample.id;
    example.from_wallet_id = transferExample.to_wallet_id;
    example.to_wallet_id = transferExample.from_wallet_id;
  }
  for (const status of [200, 201])
    spec.paths[path].post.responses[status].content[
      'application/json'
    ].example = { transfer: example };
}
writeFileSync(new URL('../openapi.yaml', import.meta.url), stringify(spec));

const collection = {
  info: {
    name: 'Ledgerly',
    schema:
      'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    description:
      'Run in order against a fresh dev database. Set adminApiKey locally; no secrets are exported. Signup scripts capture account keys and wallet IDs. Replay reuses exactly the transfer key and body.',
  },
  variable: [
    'baseUrl',
    'adminApiKey',
    'aliceKey',
    'bobKey',
    'aliceWallet',
    'bobWallet',
    'transferId',
    'depositKey',
    'transferKey',
    'reversalKey',
  ].map((key) => ({
    key,
    value: key === 'baseUrl' ? 'http://localhost:3000' : '',
    type: 'string',
  })),
  item: [],
};
function add(name, method, path, auth, data, idempotency, script) {
  const request = {
    method,
    header:
      method === 'POST'
        ? [{ key: 'Content-Type', value: 'application/json' }]
        : [],
    url: '{{baseUrl}}' + path,
  };
  if (auth)
    request.auth = {
      type: 'bearer',
      bearer: [{ key: 'token', value: `{{${auth}}}`, type: 'string' }],
    };
  if (idempotency)
    request.header.push({
      key: 'Idempotency-Key',
      value: `{{${idempotency}}}`,
    });
  if (data !== undefined)
    request.body = {
      mode: 'raw',
      raw: JSON.stringify(data, null, 2),
      options: { raw: { language: 'json' } },
    };
  const item = { name, request };
  if (script)
    item.event = [
      { listen: 'test', script: { type: 'text/javascript', exec: script } },
    ];
  collection.item.push(item);
}
add('Health', 'GET', '/health');
for (const who of ['alice', 'bob'])
  add(
    `Create ${who}`,
    'POST',
    '/v1/accounts',
    null,
    { name: who, email: `${who}.{{$guid}}@example.com` },
    null,
    [
      'pm.test("Created", () => pm.response.to.have.status(201));',
      'if (pm.response.code === 201) {',
      '  const data = pm.response.json();',
      `  pm.collectionVariables.set('${who}Key', data.apiKey);`,
      `  pm.collectionVariables.set('${who}Wallet', data.wallet.id);`,
      ...(who === 'alice'
        ? [
            '  for (const key of ["depositKey", "transferKey", "reversalKey"]) pm.collectionVariables.set(key, pm.variables.replaceIn("{{$guid}}"));',
          ]
        : []),
      '}',
    ],
  );
add('List wallets', 'GET', '/v1/wallets', 'aliceKey');
add('Get wallet', 'GET', '/v1/wallets/{{aliceWallet}}', 'aliceKey');
add(
  'Deposit',
  'POST',
  '/v1/deposits',
  'adminApiKey',
  { walletId: '{{aliceWallet}}', amountMinor: 1000 },
  'depositKey',
);
const transferBody = {
  fromWalletId: '{{aliceWallet}}',
  toWalletId: '{{bobWallet}}',
  amountMinor: 100,
  description: 'Walkthrough',
};
add(
  'Transfer',
  'POST',
  '/v1/transfers',
  'aliceKey',
  transferBody,
  'transferKey',
  [
    'pm.test("Created", () => pm.response.to.have.status(201));',
    'if (pm.response.code === 201) pm.collectionVariables.set("transferId", pm.response.json().transfer.id);',
  ],
);
add(
  'Replay same transfer',
  'POST',
  '/v1/transfers',
  'aliceKey',
  transferBody,
  'transferKey',
  [
    'pm.test("Replayed", () => { pm.response.to.have.status(200); pm.expect(pm.response.headers.get("Idempotent-Replay")).to.eql("true"); });',
  ],
);
add('Read transfer', 'GET', '/v1/transfers/{{transferId}}', 'aliceKey');
add(
  'Reverse as recipient',
  'POST',
  '/v1/transfers/{{transferId}}/reverse',
  'bobKey',
  {},
  'reversalKey',
);
add(
  'Wallet entries',
  'GET',
  '/v1/wallets/{{aliceWallet}}/entries?limit=25',
  'aliceKey',
);
add(
  'List transfers',
  'GET',
  '/v1/transfers?limit=25&walletId={{aliceWallet}}',
  'aliceKey',
);
add(
  'Withdraw',
  'POST',
  '/v1/withdrawals',
  'adminApiKey',
  { walletId: '{{aliceWallet}}', amountMinor: 100 },
  null,
);
collection.item
  .at(-1)
  .request.header.push({ key: 'Idempotency-Key', value: '{{$guid}}' });
add('Reconcile', 'GET', '/v1/admin/reconciliation', 'adminApiKey');
writeFileSync(
  new URL('../postman_collection.json', import.meta.url),
  JSON.stringify(collection, null, 2) + '\n',
);
