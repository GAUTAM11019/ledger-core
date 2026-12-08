import type { RequestHandler } from 'express';
import { ForbiddenError, UnauthorizedError } from '../errors.js';
import { authenticateKey } from '../services/auth.service.js';

export const authenticate: RequestHandler = (req, _res, next) => {
  const match = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '');
  if (!match?.[1]) {
    next(new UnauthorizedError('A Bearer API key is required'));
    return;
  }
  void authenticateKey(match[1])
    .then((auth) => {
      req.auth = auth;
      next();
    })
    .catch(next);
};

// Compose after authenticate on admin-only routes.
export const requireAdmin: RequestHandler = (req, _res, next) => {
  if (!req.auth) {
    next(new UnauthorizedError());
    return;
  }
  if (!('role' in req.auth) || req.auth.role !== 'admin') {
    next(new ForbiddenError('Admin access required'));
    return;
  }
  next();
};

export const requireAccount: RequestHandler = (req, _res, next) => {
  if (!req.auth) {
    next(new UnauthorizedError());
    return;
  }
  if (!('accountId' in req.auth)) {
    next(new ForbiddenError('An account API key is required'));
    return;
  }
  next();
};
