import { Router } from 'express';
import { getHealth } from '../services/health.service.js';

export const healthRouter = Router();
healthRouter.get('/health', (_req, res, next) => {
  void getHealth()
    .then((health) => res.json(health))
    .catch(next);
});
