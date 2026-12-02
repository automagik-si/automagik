import { betterAuth } from 'better-auth';
import { oauthProviderAuthServerMetadata } from '@better-auth/oauth-provider';
import { stockOptions } from './stock-options';

export default {
  async fetch(request: Request, env: { DB: D1Database; AUTH_SECRET: string }) {
    const auth = betterAuth({ ...stockOptions(env.AUTH_SECRET), database: env.DB });
    if (new URL(request.url).pathname === '/.well-known/oauth-authorization-server/api/auth') {
      return oauthProviderAuthServerMetadata(auth)(request);
    }
    return auth.handler(request);
  },
};
