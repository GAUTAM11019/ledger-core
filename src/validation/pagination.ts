import { z } from 'zod';

const cursor = z
  .string()
  .max(26)
  .regex(/^[A-Za-z0-9_-]+$/)
  .transform((value, ctx) => {
    const decoded = Buffer.from(value, 'base64url').toString('utf8');
    if (
      !/^[1-9][0-9]{0,18}$/.test(decoded) ||
      Buffer.from(decoded).toString('base64url') !== value ||
      BigInt(decoded) > 9223372036854775807n
    ) {
      ctx.addIssue({ code: 'custom', message: 'Invalid pagination cursor' });
      return z.NEVER;
    }
    return decoded;
  });
const date = z
  .union([z.iso.date(), z.iso.datetime({ offset: true })])
  .transform((value) => (value.length === 10 ? `${value}T00:00:00Z` : value));
const amount = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER));
const common = {
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(100))
    .default(25),
  cursor: cursor.optional(),
  from: date.optional(),
  to: date.optional(),
};
function validDates(query: {
  from?: string | undefined;
  to?: string | undefined;
}) {
  return (
    query.from === undefined ||
    query.to === undefined ||
    Date.parse(query.from) <= Date.parse(query.to)
  );
}
export const entriesQuerySchema = z
  .strictObject({
    ...common,
    direction: z.enum(['debit', 'credit']).optional(),
  })
  .refine(validDates, {
    message: 'from must be at or before to',
    path: ['to'],
  });
export const transfersQuerySchema = z
  .strictObject({
    ...common,
    type: z.enum(['transfer', 'deposit', 'withdrawal', 'reversal']).optional(),
    walletId: z.guid().optional(),
    minAmountMinor: amount.optional(),
    maxAmountMinor: amount.optional(),
  })
  .refine(validDates, { message: 'from must be at or before to', path: ['to'] })
  .refine(
    (query) =>
      query.minAmountMinor === undefined ||
      query.maxAmountMinor === undefined ||
      query.minAmountMinor <= query.maxAmountMinor,
    {
      message: 'minAmountMinor must not exceed maxAmountMinor',
      path: ['maxAmountMinor'],
    },
  );
export type EntriesQuery = z.infer<typeof entriesQuerySchema>;
export type TransfersQuery = z.infer<typeof transfersQuerySchema>;

export function page<T>(rows: T[], limit: number, id: (row: T) => string) {
  const data = rows.slice(0, limit);
  const last = data.at(-1);
  return {
    data,
    nextCursor:
      rows.length > limit && last
        ? Buffer.from(id(last)).toString('base64url')
        : null,
  };
}
