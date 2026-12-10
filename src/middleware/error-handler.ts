import type { ErrorRequestHandler } from 'express';
import {
  AppError,
  ValidationError,
  ConflictError,
  UnprocessableError,
} from '../errors.js';

function normalize(error: unknown) {
  if (error instanceof AppError) return error;
  if (typeof error !== 'object' || error === null) return error;
  if ('type' in error) {
    if (error.type === 'entity.parse.failed')
      return new ValidationError('Invalid JSON body');
    if (error.type === 'entity.too.large')
      return new AppError(413, 'PAYLOAD_TOO_LARGE', 'JSON body exceeds 10kb');
    if (
      error.type === 'encoding.unsupported' ||
      error.type === 'charset.unsupported'
    )
      return new AppError(
        415,
        'UNSUPPORTED_MEDIA_TYPE',
        'Unsupported JSON encoding',
      );
  }
  if ('code' in error) {
    if (error.code === '23505')
      return new ConflictError('Resource already exists');
    if (error.code === '23514')
      return new UnprocessableError('Request violates a data constraint');
    if (error.code === '40001' || error.code === '40P01')
      return new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'Transaction could not be completed; retry later',
      );
  }
  return error;
}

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
  const normalized = normalize(error);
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
