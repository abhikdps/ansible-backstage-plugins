import {
  decodeOAuthState,
  type AuthProviderFactory,
} from '@backstage/plugin-auth-node';

export function sameTabReturn(appUrl: string) {
  const target = new URL(appUrl);
  target.searchParams.set('aap-sign-in', 'returned');
  target.hash = '';
  return target;
}

/** Keep even rejected callback redirects on the deployment's configured app. */
export function withSameTabCallback(
  factory: AuthProviderFactory,
  appUrl: string,
  environment: string,
): AuthProviderFactory {
  const target = sameTabReturn(appUrl);
  const failure = new URL(target);
  failure.searchParams.set('aap-sign-in', 'failed');

  return options => {
    const handler = factory(options);
    return {
      start: handler.start.bind(handler),
      refresh: handler.refresh?.bind(handler),
      logout: handler.logout?.bind(handler),
      async frameHandler(req, res) {
        const sendRedirect = res.redirect.bind(res);
        try {
          const state = decodeOAuthState(String(req.query.state ?? ''));
          if (
            state.flow !== 'redirect' ||
            state.origin !== target.origin ||
            state.redirectUrl !== target.href ||
            state.env !== environment ||
            (req.query.env !== undefined && req.query.env !== environment)
          ) {
            sendRedirect(failure.href);
            return;
          }
        } catch {
          sendRedirect(failure.href);
          return;
        }

        // Backstage still validates its nonce and the provider validates PKCE.
        // Only the fixed success URL or a generic failure marker reaches the app.
        const originalRedirect = res.redirect;
        res.redirect = ((url: string) =>
          sendRedirect(
            url === target.href ? target.href : failure.href,
          )) as typeof res.redirect;
        try {
          await handler.frameHandler(req, res);
        } finally {
          res.redirect = originalRedirect;
        }
      },
    };
  };
}
