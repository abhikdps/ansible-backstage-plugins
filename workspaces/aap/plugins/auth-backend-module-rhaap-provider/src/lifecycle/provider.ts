import type { LoggerService } from '@backstage/backend-plugin-api';
import { AuthenticationError } from '@backstage/errors';
import {
  createOAuthProviderFactory,
  decodeOAuthState,
  prepareBackstageIdentityResponse,
  type OAuthAuthenticatorResult,
  type PassportProfile,
  type SignInResolverFactory,
} from '@backstage/plugin-auth-node';
import type { aapAuthAuthenticator } from '../authenticator';
import type { CallbackResponse, mountLifecycle } from './router';
import { sameTabReturn, withSameTabCallback } from './sameTab';

type ProviderOptions = Parameters<
  typeof createOAuthProviderFactory<PassportProfile>
>[0];
type Result = OAuthAuthenticatorResult<PassportProfile>;

export function lifecycleProvider(
  authenticator: ReturnType<typeof aapAuthAuthenticator>,
  resolvers: NonNullable<ProviderOptions['signInResolverFactories']>,
  environment: string,
  lifecycle: ReturnType<typeof mountLifecycle>,
  logger: LoggerService,
  sameTabAppUrl?: string,
) {
  const interactive = new WeakMap<Result, CallbackResponse>();
  const redirectRefreshes = new WeakMap<
    Result,
    { cookie: string | undefined; refresh: string }
  >();
  const returnUrl = sameTabAppUrl ? sameTabReturn(sameTabAppUrl) : undefined;
  const wrap = (factory: SignInResolverFactory): SignInResolverFactory =>
    Object.assign(
      (options?: unknown) => {
        const resolve = factory(options);
        return async (
          info: Parameters<typeof resolve>[0],
          context: Parameters<typeof resolve>[1],
        ) => {
          const identity = await resolve(info, context);
          const response = interactive.get(info.result);
          if (response) {
            interactive.delete(info.result);
            const refreshToken = info.result.session.refreshToken;
            if (!returnUrl) {
              await lifecycle.issue(response, identity.token);
            } else if (refreshToken) {
              await lifecycle.issue(response, identity.token, {
                refreshToken,
                principal:
                  prepareBackstageIdentityResponse(identity).identity
                    .userEntityRef,
              });
            }
          }
          const redirect = redirectRefreshes.get(info.result);
          if (redirect) {
            redirectRefreshes.delete(info.result);
            const principal =
              prepareBackstageIdentityResponse(identity).identity.userEntityRef;
            if (
              !(await lifecycle.bindRedirectToken(
                redirect.cookie,
                redirect.refresh,
                info.result.session.refreshToken ?? redirect.refresh,
                principal,
                identity.token,
              ))
            ) {
              throw new AuthenticationError(
                'The AAP handoff no longer matches this browser session.',
              );
            }
          }
          return identity;
        };
      },
      { optionsJsonSchema: factory.optionsJsonSchema },
    );

  const wrapped: typeof authenticator = {
    ...authenticator,
    async authenticate(input, context) {
      const result = await authenticator.authenticate(input, context);
      const response = input.req.res;
      const callbackEnvironment = decodeOAuthState(
        String(input.req.query.state),
      ).env;
      if (
        response &&
        callbackEnvironment === environment &&
        result.fullProfile.isAapSuperuser === true
      ) {
        interactive.set(result, response);
      }
      return result;
    },
    async refresh(input, context) {
      if (await lifecycle.canRefresh())
        return authenticator.refresh(input, context);
      const cookie = input.req.get('cookie');
      if (
        !returnUrl ||
        !(await lifecycle.canRefreshRedirect(cookie, input.refreshToken))
      ) {
        throw new AuthenticationError(
          'Sign in with AAP to verify the current connection.',
        );
      }
      const result = await authenticator.refresh(input, context);
      if (result.fullProfile.isAapSuperuser !== true) {
        throw new AuthenticationError(
          'The AAP handoff requires a current AAP administrator.',
        );
      }
      redirectRefreshes.set(result, { cookie, refresh: input.refreshToken });
      return result;
    },
    async logout(input, context) {
      if (input.req.res) {
        await lifecycle
          .clear(input.req.res, input.req.get('cookie'))
          .catch(() => {
            logger.warn('Portal handoff proof cleanup failed during logout.');
          });
      }
      try {
        await authenticator.logout?.(input, context);
      } catch {
        logger.warn('AAP token revocation failed during Portal logout.');
      }
    },
  };
  const provider = createOAuthProviderFactory({
    authenticator: wrapped,
    ...(returnUrl && {
      stateTransform: async state => ({
        state: {
          ...state,
          flow: 'redirect',
          origin: returnUrl.origin,
          redirectUrl: returnUrl.href,
        },
      }),
    }),
    signInResolverFactories: Object.fromEntries(
      Object.entries(resolvers).map(([name, factory]) => [name, wrap(factory)]),
    ),
  });
  return sameTabAppUrl
    ? withSameTabCallback(provider, sameTabAppUrl, environment)
    : provider;
}
