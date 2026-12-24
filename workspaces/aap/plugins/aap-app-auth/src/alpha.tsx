import {
  createFrontendModule,
  type FrontendModule,
} from '@backstage/frontend-plugin-api';
import { createAapAuthApiExtension } from './extensions/authApi';
import { createAapSignInPageExtension } from './extensions/signInPage';
import { createAapLogoutProfileItem } from './profile';
import { createAapSettingsExtension } from './extensions/settings';
import { AppRootWrapperBlueprint } from '@backstage/plugin-app-react';
import { compatWrapper } from '@backstage/core-compat-api';
import { lazy, Suspense, type ReactNode } from 'react';
import { configApiRef, useApi } from '@backstage/core-plugin-api';

const SetupEntry = lazy(async () => {
  const signIn = await import('./components/SignInPage');
  return { default: signIn.SetupEntry };
});

function SetupEntryWrapper({ children }: { children: ReactNode }) {
  const config = useApi(configApiRef);
  if (!config.getOptionalBoolean('ansible.portal.onboarding.enabled')) {
    return <>{children}</>;
  }
  return (
    <Suspense fallback={null}>
      {compatWrapper(<SetupEntry>{children}</SetupEntry>)}
    </Suspense>
  );
}

/** Combined compatibility entry. Use /api-module for API-only host integration. */
const aapAppAuth: FrontendModule = createFrontendModule({
  pluginId: 'app',
  extensions: [
    createAapLogoutProfileItem(),
    createAapAuthApiExtension(),
    createAapSignInPageExtension(),
    createAapSettingsExtension(),
    AppRootWrapperBlueprint.make({
      name: 'portal-setup',
      params: { component: SetupEntryWrapper },
    }),
  ],
});
export default aapAppAuth;
