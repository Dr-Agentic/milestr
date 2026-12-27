import { createPublicKey, verify } from 'node:crypto';
import type { JsonWebKey } from 'node:crypto';
import { fail, safeEqual } from './common';

export interface OidcProvider {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  keys(): Promise<Array<JsonWebKey & { kid?: string }>>;
  fetch?: typeof fetch;
}

export interface VerifiedIdentity {
  googleSub: string;
  cognitoSub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  avatarUrl: string | null;
  authTime: number;
}

export async function verifyIdToken(provider: OidcProvider, token: string, nonce: string, now: number): Promise<VerifiedIdentity> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('Malformed token');
    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('Unsupported token signature');
    const jwk = (await provider.keys()).find((k) => k.kid === header.kid);
    if (!jwk) throw new Error('Unknown signing key');
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    if (!verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), key, Buffer.from(parts[2]!, 'base64url'))) {
      throw new Error('Invalid signature');
    }
    const seconds = Math.floor(now / 1000);
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== provider.issuer || !audience.includes(provider.clientId)) throw new Error('Invalid issuer or audience');
    if (audience.length > 1 && claims.azp !== provider.clientId) throw new Error('Invalid authorized party');
    if (typeof claims.exp !== 'number' || claims.exp <= seconds) throw new Error('Expired token');
    if (typeof claims.iat !== 'number' || claims.iat > seconds + 60) throw new Error('Invalid issued time');
    if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > seconds + 60)) throw new Error('Token not yet valid');
    if (claims.token_use !== 'id') throw new Error('Expected an ID token');
    if (typeof claims.nonce !== 'string' || !safeEqual(claims.nonce, nonce)) throw new Error('Invalid nonce');
    if (typeof claims.sub !== 'string' || !claims.sub) throw new Error('Missing subject');
    const identities = typeof claims.identities === 'string' ? JSON.parse(claims.identities) : claims.identities;
    const google = Array.isArray(identities) ? identities.find((i: any) => i && i.providerName === 'Google') : undefined;
    if (!google || typeof google.userId !== 'string' || !google.userId) throw new Error('Missing Google identity');
    if (typeof claims.email !== 'string' || !claims.email) throw new Error('Missing email');
    return {
      googleSub: google.userId,
      cognitoSub: claims.sub,
      email: claims.email.toLowerCase(),
      emailVerified: claims.email_verified === true || claims.email_verified === 'true',
      name: typeof claims.name === 'string' && claims.name ? claims.name.slice(0, 200) : claims.email,
      avatarUrl: typeof claims.picture === 'string' ? claims.picture : null,
      authTime: typeof claims.auth_time === 'number' ? claims.auth_time * 1000 : 0
    };
  } catch (error) {
    return fail('FORBIDDEN', 'Sign-in verification failed: ' + (error instanceof Error ? error.message : 'invalid token'));
  }
}
