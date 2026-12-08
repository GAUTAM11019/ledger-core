import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import { createAccount } from '../services/accounts.service.js';

const signupSchema = z.strictObject({
  name: z.string().trim().min(1),
  email: z.email().trim(),
});
export const accountsRouter = Router();
accountsRouter.post(
  '/v1/accounts',
  validate('body', signupSchema),
  (req, res, next) => {
    void createAccount(req.body as z.infer<typeof signupSchema>)
      .then((result) => {
        res.setHeader('Cache-Control', 'no-store');
        res.status(201).json(result);
      })
      .catch(next);
  },
);
