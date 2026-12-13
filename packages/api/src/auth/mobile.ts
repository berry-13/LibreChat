import { z } from 'zod';
import { createHash, randomBytes } from 'node:crypto';
import { getTenantId, logger } from '@librechat/data-schemas';
import { defaultSocialLogins, DEFAULT_OAUTH_STATE_TTL_MS, Time } from 'librechat-data-provider';
import type { Request, RequestHandler, Response, NextFunction } from 'express';
import type { UserRecord } from '@librechat/data-schemas';
import type { Keyv } from 'keyv';
import type { OpenIDTokenSet } from './openid/types';
import type { GetAppConfig } from './provision';
import { getAzureResponseEndpoint, sanitizeAzureUser } from '~/cdn/response';
import { createPrivateTextCipher } from '~/protection/private/crypto';
import { onMobileState, verifiedState } from './mobileState';
import { resolvePreAuthAppConfig } from '~/app/resolve';
import { getSafeErrorMetadata } from '~/utils/errors';
import { consumeCacheEntry } from '~/cache/consume';
import { isTokenRetired } from './twoFactor';
import { isEnabled } from '~/utils/common';

const redirect = 'librechat://auth/callback';
const providers = ['google', 'facebook', 'github', 'discord', 'apple', 'openID', 'saml'] as const;
const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
const authorization = z.strictObject({
  provider: z.enum(providers),
  redirect_uri: z.literal(redirect),
  response_type: z.literal('code'),
  code_challenge_method: z.literal('S256'),
  code_challenge: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .refine((challenge) => Buffer.from(challenge, 'base64url').toString('base64url') === challenge),
  state: z.string().regex(/^[A-Za-z0-9_-]{22,128}$/),
  profile: z.string().min(1).max(2048).optional(),
});
const exchange = z.strictObject({
  code: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  redirect_uri: z.literal(redirect),
});

type User = UserRecord & { tokenset?: OpenIDTokenSet };
type MobileRequest = Request & { user?: User; banned?: boolean };
type BrowserLogin = { state: string; challenge: string; expiresAt: number };
type Grant = {
  userId: string;
  provider: string;
  subject?: string;
  issuer?: string;
  tenantId?: string;
  tokenset?: OpenIDTokenSet;
  issuedAtMs: number;
};

interface Dependencies {
  env: NodeJS.ProcessEnv;
  getAppConfig: GetAppConfig;
  hasStrategy: (provider: string) => boolean;
  shouldUseSecureCookie: () => boolean;
  getCache: () => Keyv;
  getUserById: (id: string) => Promise<UserRecord | null>;
  checkBan: (req: MobileRequest, res: Response) => Promise<void>;
  issueOAuthTokens: (req: MobileRequest, res: Response) => Promise<string | undefined>;
}

const subject = (user: UserRecord) => user[`${user.provider}Id` as keyof UserRecord]?.toString();

function handle(
  handler: (req: MobileRequest, res: Response, next: NextFunction) => Promise<void>,
): RequestHandler {
  return async (req, res, next) => {
    try {
      await handler(req as MobileRequest, res, next);
    } catch (error) {
      logger.error('[mobileAuth] Sign-in unavailable', getSafeErrorMetadata(error));
      if (!res.headersSent) res.status(503).json({ error: 'temporarily_unavailable' });
    }
  };
}

export function createMobileAuth(deps: Dependencies): {
  enabled: boolean;
  config: RequestHandler;
  authorize: RequestHandler;
  callback: RequestHandler;
  token: RequestHandler;
} {
  const { env } = deps;
  const enabled = isEnabled(env.MOBILE_AUTH_ENABLED) && isEnabled(env.ALLOW_SOCIAL_LOGIN);
  const cipher = enabled ? createPrivateTextCipher(env.CREDS_KEY ?? '') : undefined;
  const binding = (purpose: string, ...parts: string[]) => [
    'mobile-auth-v1',
    purpose,
    getTenantId() ?? '',
    ...parts,
  ];
  const cookie = (provider: string, state: string) => {
    const post = provider === 'saml' || provider === 'apple';
    const secure = post || deps.shouldUseSecureCookie();
    return {
      name: `${secure ? '__Host-' : ''}mobile_auth_${digest(state)}`,
      options: {
        secure,
        httpOnly: true,
        path: '/',
        sameSite: post ? ('none' as const) : ('lax' as const),
      },
    };
  };

  async function available() {
    const config = await resolvePreAuthAppConfig(deps.getAppConfig);
    const allowed = config.registration?.socialLogins ?? defaultSocialLogins;
    return providers.filter((name) => {
      const provider = name.toLowerCase();
      // Match the sign-in page when both enterprise providers are configured.
      if (provider === 'saml' && deps.hasStrategy('openid')) return false;
      if (provider === 'apple' && (!env.APPLE_TEAM_ID || !env.APPLE_KEY_ID)) return false;
      return allowed.includes(provider) && deps.hasStrategy(provider);
    });
  }

  const config = handle(async (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ protocolVersion: 1, providers: await available() });
  });

  const authorize = handle(async (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    const parsed = authorization.safeParse(req.query);
    if (!cipher || !parsed.success || !(await available()).includes(parsed.data.provider)) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    const { state, code_challenge: challenge } = parsed.data;
    const provider = parsed.data.provider.toLowerCase();
    // Bind to the actual Passport state, including SAML RelayState. Another sign-in in this
    // browser must never finish the app's authorization, even for the same provider.
    onMobileState(req, (providerState) => {
      const { name, options } = cookie(provider, providerState);
      const maxAge = DEFAULT_OAUTH_STATE_TTL_MS;
      const payload = JSON.stringify({ state, challenge, expiresAt: Date.now() + maxAge });
      res.cookie(name, cipher.seal(payload, binding('login', provider, providerState)), {
        ...options,
        maxAge,
      });
    });
    // Dispatch to the existing OAuth router without leaking app parameters into Passport.
    // openid-client distinguishes login from callback by the query on originalUrl.
    req.url = '/' + provider;
    req.originalUrl = '/oauth/' + provider;
    next();
  });

  const callback = handle(async (req, res, next) => {
    const user = req.user;
    if (!cipher || !user || res.headersSent) return next();
    const provider = user.provider;
    const state = provider === 'openid' ? req.query.state : verifiedState.get(req);
    if (typeof state !== 'string' || !state) return next();
    const { name, options } = cookie(provider, state);
    const envelope = req.cookies?.[name];
    if (!envelope) return next();

    res.clearCookie(name, options);
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    let login: BrowserLogin;
    try {
      login = JSON.parse(cipher.open(envelope, binding('login', provider, state)));
    } catch {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    if (login.expiresAt <= Date.now()) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    await deps.checkBan(req, res);
    if (req.banned || res.headersSent) return;

    const grant: Grant = {
      userId: user._id.toString(),
      tenantId: user.tenantId,
      provider,
      subject: subject(user),
      issuer: user.openidIssuer,
      tokenset: provider === 'openid' ? user.tokenset : undefined,
      issuedAtMs: Date.now(),
    };
    const code = randomBytes(32).toString('base64url');
    // Bind the ciphertext to the code, tenant and S256 challenge. The cache holds neither
    // a redeemable code nor a plaintext OpenID token set.
    const sealed = cipher.seal(JSON.stringify(grant), binding('grant', code, login.challenge));
    if (!(await deps.getCache().set(digest(code), sealed, Time.ONE_MINUTE))) {
      res.status(503).json({ error: 'temporarily_unavailable' });
      return;
    }
    const url = new URL(redirect);
    url.searchParams.set('state', login.state);
    url.searchParams.set('code', code);
    res.redirect(303, url.toString());
  });

  const token = handle(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const parsed = exchange.safeParse(req.body);
    if (!cipher || !req.is('application/json') || !parsed.success) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    const { code, code_verifier: verifier } = parsed.data;
    const consumed = await consumeCacheEntry<string>(deps.getCache(), digest(code));
    if (!consumed) {
      res.status(400).json({ error: 'invalid_grant' });
      return;
    }
    let grant: Grant;
    try {
      grant = JSON.parse(cipher.open(consumed.value, binding('grant', code, digest(verifier))));
    } catch {
      res.status(400).json({ error: 'invalid_grant' });
      return;
    }
    const user = await deps.getUserById(grant.userId);
    if (
      !user ||
      user.provider !== grant.provider ||
      user.tenantId !== grant.tenantId ||
      user.openidIssuer !== grant.issuer ||
      subject(user) !== grant.subject ||
      isTokenRetired(grant, user)
    ) {
      res.status(400).json({ error: 'invalid_grant' });
      return;
    }
    req.user = { ...user, tokenset: grant.tokenset };
    await deps.checkBan(req, res);
    if (req.banned || res.headersSent) return;
    const bearer = await deps.issueOAuthTokens(req, res);
    if (!bearer) {
      res.status(503).json({ error: 'temporarily_unavailable' });
      return;
    }
    const { name, username, email, role, avatar, twoFactorEnabled, personalization } = user;
    res.json({
      token: bearer,
      user: sanitizeAzureUser(
        {
          _id: grant.userId,
          name,
          username,
          email,
          role,
          avatar,
          twoFactorEnabled,
          personalization: { memories: personalization?.memories },
        },
        getAzureResponseEndpoint(env),
      ),
    });
  });

  return { enabled, config, authorize, callback, token };
}
