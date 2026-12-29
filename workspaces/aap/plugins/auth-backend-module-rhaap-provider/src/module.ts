import {
  createBackendModule,
  coreServices,
} from '@backstage/backend-plugin-api';
import {
  authProvidersExtensionPoint,
  createOAuthProviderFactory,
} from '@backstage/plugin-auth-node';
import { ansibleServiceRef, userProvisionerRef } from '@ansible/aap-node';
import { AAPAuthSignInResolvers } from './resolvers';
import { aapAuthAuthenticator } from './authenticator';
import { createUserJobTemplatesRouter } from './userJobTemplatesRouter';
import { readRhaapProviderConfig } from './rhaapProviderConfig';
import { openLifecycle } from './lifecycle/store';
import { mountLifecycle } from './lifecycle/router';
import { lifecycleProvider } from './lifecycle/provider';

export const authModuleRhaapProvider = createBackendModule({
  pluginId: 'auth',
  moduleId: 'rhaap-provider',
  /** Declare dependencies for the AAP OAuth provider and authenticated user-job-template routes. */
  register(reg) {
    reg.registerInit({
      deps: {
        providers: authProvidersExtensionPoint,
        ansibleService: ansibleServiceRef,
        userProvisioner: userProvisionerRef,
        config: coreServices.rootConfig,
        httpRouter: coreServices.httpRouter,
        httpAuth: coreServices.httpAuth,
        logger: coreServices.logger,
        database: coreServices.database,
        auth: coreServices.auth,
        permissions: coreServices.permissions,
      },
      /** Register the AAP OAuth provider, sign-in resolvers and user-job-template router. */
      async init({
        providers,
        ansibleService,
        userProvisioner,
        config,
        httpRouter,
        httpAuth,
        logger,
        database,
        auth,
        permissions,
      }) {
        const authBaseUrl = config.getString('backend.baseUrl');
        const authenticator = aapAuthAuthenticator(ansibleService);
        const signInResolverFactories = {
          usernameMatchingUser:
            AAPAuthSignInResolvers.createUsernameMatchingUser(config),
          allowNewAAPUserSignIn: AAPAuthSignInResolvers.allowNewAAPUserSignIn({
            userProvisioner,
            config,
          }),
        };
        let factory = createOAuthProviderFactory({
          authenticator,
          signInResolverFactories,
        });
        if (config.getOptionalBoolean('ansible.portal.authLifecycle.enabled')) {
          if (!config.getOptionalBoolean('permission.enabled')) {
            throw new Error(
              'Portal authentication handoff requires authorization to be enabled.',
            );
          }
          const environment =
            config.getOptionalString('auth.environment') ?? 'development';
          const provider = readRhaapProviderConfig(config, authBaseUrl);
          const sameTab = config.getOptionalBoolean(
            'ansible.portal.authLifecycle.sameTab',
          );
          const store = await openLifecycle(await database.getClient(), {
            environment,
            provider,
            aapUrl: config.getOptionalString('ansible.rhaap.baseUrl'),
            aapCheckSSL:
              config.getOptionalBoolean('ansible.rhaap.checkSSL') ?? true,
            portalUrl: config.getString('app.baseUrl'),
            resolvers: config.getOptional(
              `auth.providers.rhaap.${environment}.signIn.resolvers`,
            ),
          });
          const lifecycle = mountLifecycle({
            config,
            store,
            auth,
            httpAuth,
            permissions,
            httpRouter,
            logger,
            browserLogout: sameTab ? provider : undefined,
          });
          factory = lifecycleProvider(
            authenticator,
            signInResolverFactories,
            environment,
            lifecycle,
            logger,
            sameTab ? config.getString('app.baseUrl') : undefined,
          );
        }
        providers.registerProvider({ providerId: 'rhaap', factory });

        const userJobTemplatesRouter = createUserJobTemplatesRouter({
          logger,
          config,
          httpAuth,
          ansibleService,
          authBaseUrl,
        });
        httpRouter.use(userJobTemplatesRouter as any);
        httpRouter.addAuthPolicy({
          path: '/rhaap/user-job-templates',
          allow: 'unauthenticated',
        });
      },
    });
  },
});
