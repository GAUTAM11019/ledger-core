import type { ErrorRequestHandler } from 'express';
import { AppError, ValidationError } from '../errors.js';

export const errorHandler: ErrorRequestHandler = (
  error: unknown,
  req,
  res,
  next,
) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  const normalized =
    error instanceof SyntaxError &&
    'type' in error &&
    error.type === 'entity.parse.failed'
      ? new ValidationError('Invalid JSON body')
      : error;
  const known = normalized instanceof AppError;
  if (!known) req.log.error({ requestId: req.id }, 'Request failed');
  res.status(known ? normalized.status : 500).json({
    error: {
      code: known ? normalized.code : 'INTERNAL_ERROR',
      message: known ? normalized.message : 'Internal server error',
      ...(known && normalized.details !== undefined
        ? { details: normalized.details }
        : {}),
      requestId: String(req.id),
    },
  });
};
