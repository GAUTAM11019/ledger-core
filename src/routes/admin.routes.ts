import { Router } from 'express';
import { authenticate, requireAdmin } from '../middleware/auth.js';
import { reconcile } from '../services/reconciliation.service.js';
import { stringifyExactJson } from '../serialization/exact-json.js';

export const adminRouter = Router();
adminRouter.get(
  '/v1/admin/reconciliation',
  authenticate,
  requireAdmin,
  (_req, res, next) => {
    void reconcile()
      .then((report) => {
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).type('json').send(stringifyExactJson(report));
      })
      .catch(next);
  },
);
