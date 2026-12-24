import {
  configApiRef,
  discoveryApiRef,
  useApi,
  type SignInPageProps,
} from '@backstage/core-plugin-api';
import {
  Content,
  Header,
  Page,
  Progress,
  SignInPage as CoreSignInPage,
} from '@backstage/core-components';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import { useEffect, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { rhAapAuthApiRef } from '../../api';
import { LifecycleSignInPage } from './LifecycleSignInPage';

const SIGN_IN_ERROR_MESSAGE =
  'We could not sign you in with Ansible Automation Platform. Please try again.';
const SAFE_SIGN_IN_ERROR_NAMES = new Set([
  'AuthenticationError',
  'Error',
  'NotAllowedError',
  'PopupClosedError',
  'PopupRejectedError',
  'ResponseError',
]);

function safeSignInErrorName(error: Error): string {
  return SAFE_SIGN_IN_ERROR_NAMES.has(error.name) ? error.name : 'UnknownError';
}

function AapSignInError({
  error,
}: Readonly<{ error?: Error }>): React.JSX.Element {
  const [searchParams, setSearchParams] = useSearchParams();

  useEffect(() => {
    if (error) {
      // eslint-disable-next-line no-console
      console.error(
        'Ansible Automation Platform sign-in failed.',
        safeSignInErrorName(error),
      );
    }
  }, [error]);

  useEffect(() => {
    if (!searchParams.has('error')) {
      return;
    }

    const nextSearchParams = new URLSearchParams(searchParams);
    nextSearchParams.delete('error');
    nextSearchParams.delete('error_description');
    setSearchParams(nextSearchParams, { replace: true });
  }, [searchParams, setSearchParams]);

  return <Alert severity="error">{SIGN_IN_ERROR_MESSAGE}</Alert>;
}

export function SignInPage(props: SignInPageProps): React.JSX.Element {
  return (
    <SetupEntry>
      <ExistingSignInPage {...props} />
    </SetupEntry>
  );
}

export function SetupEntry({ children }: { children: ReactNode }) {
  const config = useApi(configApiRef);
  if (!config.getOptionalBoolean('ansible.portal.onboarding.enabled')) {
    return <>{children}</>;
  }
  return <ActiveSetupEntry>{children}</ActiveSetupEntry>;
}

function ActiveSetupEntry({ children }: { children: ReactNode }) {
  const discovery = useApi(discoveryApiRef);
  const config = useApi(configApiRef);
  const [setup, setSetup] = useState<string | null>();
  useEffect(() => {
    const abort = new AbortController();
    async function check() {
      try {
        const url = `${await discovery.getBaseUrl('portal-admin')}/setup`;
        const response = await fetch(`${url}/status`, {
          signal: abort.signal,
          headers: { Accept: 'application/json' },
        });
        const status = response.ok ? await response.json() : undefined;
        if (!abort.signal.aborted) {
          setSetup(
            ['setup', 'pending-restart'].includes(status?.state) ? url : null,
          );
        }
      } catch {
        if (!abort.signal.aborted) setSetup(null);
      }
    }
    void check();
    return () => abort.abort();
  }, [discovery]);
  if (setup === undefined) return <Progress />;
  if (!setup) return <>{children}</>;
  return (
    <Page themeId="home">
      <Header title={config.getString('app.title')} />
      <Content>
        <Button variant="contained" href={setup}>
          Open Portal setup
        </Button>
      </Content>
    </Page>
  );
}

function ExistingSignInPage(props: SignInPageProps) {
  const config = useApi(configApiRef);
  if (config.getOptionalBoolean('ansible.portal.authLifecycle.enabled')) {
    return <LifecycleSignInPage {...props} />;
  }
  return (
    <CoreSignInPage
      {...props}
      auto
      ErrorComponent={AapSignInError}
      provider={{
        id: 'rhaap',
        title: 'Ansible Automation Platform',
        message: 'Sign in using Ansible Automation Platform',
        apiRef: rhAapAuthApiRef,
      }}
    />
  );
}
