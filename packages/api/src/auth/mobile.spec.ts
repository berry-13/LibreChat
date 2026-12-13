import { Keyv } from 'keyv';
import express from 'express';
import request from 'supertest';
import { FileSources } from 'librechat-data-provider';
import { createHash, randomBytes } from 'node:crypto';
import { createOAuthStateStore } from '~/oauth/state';
import { createMobileAuth } from './mobile';

it('keeps a parallel browser login separate and expires the app grant after one minute', async () => {
  const app = express();
  const cache = new Keyv();
  const provider = 'github';
  const user = {
    _id: '1',
    id: '1',
    provider,
    githubId: 'external',
    email: 'test@example.org',
    emailVerified: true,
  };
  const store = createOAuthStateStore({ provider, secret: 'test-state', secureCookie: false });
  const mobile = createMobileAuth({
    env: {
      MOBILE_AUTH_ENABLED: 'true',
      ALLOW_SOCIAL_LOGIN: 'true',
      CREDS_KEY: randomBytes(32).toString('hex'),
    },
    getAppConfig: async () => ({
      config: {},
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
    }),
    hasStrategy: (name) => name === provider,
    shouldUseSecureCookie: () => false,
    getCache: () => cache,
    getUserById: async () => user,
    checkBan: async () => {},
    issueOAuthTokens: async () => 'access-token',
  });
  app.use(express.json());
  app.use((req, _res, next) => {
    req.cookies = Object.fromEntries(
      (req.headers.cookie ?? '').split('; ').map((pair) => {
        const [name, value] = pair.split('=');
        return [name, decodeURIComponent(value)];
      }),
    );
    next();
  });
  const oauth = express.Router();
  oauth.get('/github', (req, res, next) => {
    store.store(req, (error, state) => (error ? next(error) : res.json({ state })));
  });
  app.get('/authorize', mobile.authorize, oauth);
  app.use('/oauth', oauth);
  app.get(
    '/callback',
    (req, res, next) => {
      store.verify(req, req.query.state, (error, ok) => {
        if (!ok) return res.sendStatus(403);
        req.user = user;
        next(error);
      });
    },
    mobile.callback,
    (_req, res) => {
      res.sendStatus(204);
    },
  );
  app.post('/token', mobile.token);

  const browser = request.agent(app);
  const verifier = randomBytes(32).toString('base64url');
  const redirect = 'librechat://auth/callback';
  const start = await browser
    .get('/authorize')
    .query({
      provider,
      redirect_uri: redirect,
      response_type: 'code',
      state: randomBytes(24).toString('base64url'),
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    })
    .expect(200);
  const web = await browser.get('/oauth/github').expect(200);
  await browser.get('/callback').query(web.body).expect(204);
  const callback = await browser.get('/callback').query(start.body).expect(303);
  const code = new URL(callback.headers.location).searchParams.get('code');
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
  try {
    const result = await request(app)
      .post('/token')
      .send({ code, code_verifier: verifier, redirect_uri: redirect });
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: 'invalid_grant' });
  } finally {
    clock.mockRestore();
  }
});
