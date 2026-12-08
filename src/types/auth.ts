export type AccountAuth = { accountId: string; keyId: string };
export type Auth = AccountAuth | { role: 'admin' };

declare module 'express-serve-static-core' {
  interface Request {
    auth?: Auth;
  }
}
