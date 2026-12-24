import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  createOAuthProviderFactory,
  decodeOAuthState,
  type OAuthAuthenticatorResult,
  type PassportProfile,
  type SignInResolverFactory,
} from '@backstage/plugin-auth-node';
import type { aapAuthAuthenticator } from '../authenticator';
import type { CallbackResponse, mountLifecycle } from './router';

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
) {
  const interactive = new WeakMap<Result, CallbackResponse>();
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
            await lifecycle.issue(response, identity.token);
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
  return createOAuthProviderFactory({
    authenticator: wrapped,
    signInResolverFactories: Object.fromEntries(
      Object.entries(resolvers).map(([name, factory]) => [name, wrap(factory)]),
    ),
  });
}
