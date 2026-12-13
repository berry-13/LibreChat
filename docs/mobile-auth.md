# Native sign-in

Mobile authentication is opt-in. The iOS app discovers the extension on its selected LibreChat server. Existing browser sign-in keeps its own callback and session.

## Deployment

1. Deploy this fork's server and rebuild its workspace packages together. Serve LibreChat over HTTPS and set `DOMAIN_SERVER` to its public URL, including any base path.
2. Enable `ALLOW_SOCIAL_LOGIN=true` and `MOBILE_AUTH_ENABLED=true`. Configure each provider as for web sign-in and include its lowercase name in `registration.socialLogins` in `librechat.yaml`. The app uses `openID` on the wire for the `openid` provider.
3. Keep the provider's registered redirect URI or SAML assertion consumer URL pointed at the existing HTTPS server callback, normally `<DOMAIN_SERVER>/oauth/<provider>/callback`. Only LibreChat redirects to `librechat://auth/callback`. Keep MFA enabled at the identity provider. Local and LDAP sign-ins continue to use LibreChat's credential and two-factor endpoints.
4. Use a private, persistent 64-hex-character `CREDS_KEY` and the normal signing and session secrets. Keep them consistent across replicas. Use shared Redis with `GETDEL` support for replicated deployments, including the `MOBILE_OAUTH_EXCHANGE` cache. A single process can use the default memory store.
5. Forward the same trusted tenant context on the mobile and OAuth paths. Preserve cookies, including secure cross-site cookies for Apple and SAML POST callbacks. Keep authorization queries, cookies, redirect locations and token request and response bodies out of logs.

## Verification

- `GET /api/auth/mobile/config` returns protocol version 1 and the available providers. With the flag off, the three mobile endpoints return 404 after restart.
- Start a sign-in from iOS with a test account. `GET /api/auth/mobile/authorize` requires the exact app callback, a fresh state, the code response type and an S256 challenge. The app receives only its state and a one-time code.
- `POST /api/auth/mobile/token` accepts JSON containing `code`, `code_verifier` and `redirect_uri`. A successful exchange issues the ordinary bearer, user and refresh cookies. Verify profile access, refresh and logout. Codes expire in 60 seconds and a failed verifier consumes the code. Repeated sign-ins and exchanges count against the existing login limiter.
