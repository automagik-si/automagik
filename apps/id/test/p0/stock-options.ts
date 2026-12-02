// Upstream capability fixture only. ID does not register these plugins or routes.
import { oauthDeviceAuthorization, oauthProvider } from '@better-auth/oauth-provider';
import { jwt, organization } from 'better-auth/plugins';
import { passkey } from '@better-auth/passkey';
import { localResource, remoteResource } from './store';

export const stockOrigin = 'https://id.example.test';
export const stockIssuer = stockOrigin + '/api/auth';
export const stockScope = 'brain:read';

export function stockOptions(secret: string) {
  return {
    secret, baseURL: stockOrigin, basePath: '/api/auth',
    logger: { disabled: true },
    emailAndPassword: { enabled: true }, // For disposable org and device-approver identities.
    rateLimit: { enabled: true, window: 60, max: 60, storage: 'database' as const },
    advanced: { ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] } },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      organization(),
      passkey({ rpID: 'id.example.test', origin: stockOrigin, registration: { requireSession: true } }),
      oauthProvider({
        loginPage: '/sign-in', consentPage: '/consent',
        scopes: ['openid', 'profile', 'offline_access', stockScope],
        grantTypes: ['authorization_code', 'refresh_token', 'client_credentials', 'urn:ietf:params:oauth:grant-type:device_code'],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        resources: [localResource, remoteResource],
        clientRegistrationDefaultResources: [localResource],
        enforcePerClientResources: true,
        refreshTokenReuseInterval: 0,
      }),
      oauthDeviceAuthorization({
        verificationUri: stockOrigin + '/activate',
        expiresIn: '10m',
        interval: '5s',
      }),
    ],
  };
}
