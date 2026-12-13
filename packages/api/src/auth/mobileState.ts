import { randomBytes } from 'node:crypto';
import type { Request } from 'express';

/** Only values verified by the provider's state store can identify a social or SAML callback. */
export const verifiedState: WeakMap<Request, string> = new WeakMap();

/** A mobile authorization registers a one-request continuation before it calls Passport.
 * A regular browser login, including one in a different tab, has no continuation. */
const pending = new WeakMap<Request, (state: string) => void>();

export function onMobileState(req: Request, bind: (state: string) => void): void {
  pending.set(req, bind);
}

export function bindMobileState(req: Request, state: string): void {
  pending.get(req)?.(state);
}

export function bindMobileOpenID(req: Request, params: URLSearchParams): URLSearchParams {
  const state = params.get('state');
  if (state && pending.has(req)) {
    // openid-client can replace state when the issuer omits S256 metadata and nonce is absent.
    if (!params.has('nonce')) {
      params.set('nonce', randomBytes(32).toString('base64url'));
    }
    bindMobileState(req, state);
  }
  return params;
}
