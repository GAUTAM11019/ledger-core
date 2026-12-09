import type { RequestHandler } from 'express';
import type { ZodType } from 'zod';
import { ValidationError } from '../errors.js';

export function validate(
  target: 'body' | 'query' | 'params' | 'headers',
  schema: ZodType,
): RequestHandler {
  return (req, _res, next) => {
    const parsed = schema.safeParse(req[target]);
    if (!parsed.success) {
      next(
        new ValidationError('Request validation failed', {
          location: target,
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path,
            code: issue.code,
            message: issue.message,
          })),
        }),
      );
      return;
    }
    // Express 4 exposes writable body/query/params; handlers consume parsed values.
    Object.assign(req, { [target]: parsed.data });
    next();
  };
}
