import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Content,
  Header,
  Page,
  UserIdentity,
} from '@backstage/core-components';
import {
  configApiRef,
  discoveryApiRef,
  errorApiRef,
  useApi,
  type IdentityApi,
  type SignInPageProps,
} from '@backstage/core-plugin-api';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { rhAapAuthApiRef } from '../../api';
import { performAapLogout } from '../../logout';

type LifecycleStatus = {
  ready: boolean;
  recoveryAvailable: boolean;
  recoveryClaimed: boolean;
};

export function LifecycleSignInPage({ onSignInSuccess }: SignInPageProps) {
  const auth = useApi(rhAapAuthApiRef);
  const config = useApi(configApiRef);
  const errors = useApi(errorApiRef);
  const discovery = useApi(discoveryApiRef);
  const [status, setStatus] = useState<LifecycleStatus>();
  const [signedIn, setSignedIn] = useState<{
    identity: IdentityApi;
    token?: string;
  }>();
  const [credential, setCredential] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const lifecycleRequest = useCallback(
    async (operation = '', options?: RequestInit) => {
      const base = await discovery.getBaseUrl('auth');
      const response = await fetch(`${base}/rhaap/lifecycle${operation}`, {
        credentials: 'include',
        ...options,
      });
      if (!response.ok) throw new Error('Portal lifecycle request failed.');
      return response;
    },
    [discovery],
  );

  useEffect(() => {
    let active = true;
    lifecycleRequest()
      .then(response => response.json() as Promise<LifecycleStatus>)
      .then(async value => {
        if (value.ready && !value.recoveryClaimed) {
          // An existing browser session can survive navigation. An optional lookup
          // never starts an OAuth popup for a signed-out user.
          const existing = await auth
            .getBackstageIdentity({ optional: true })
            .catch(() => undefined);
          if (existing && active) {
            const profile = await auth
              .getProfile({ optional: true })
              .catch(() => undefined);
            if (active)
              onSignInSuccess(
                UserIdentity.create({
                  authApi: auth,
                  identity: existing.identity,
                  profile,
                }),
              );
            return;
          }
        }
        if (active) setStatus(value);
      })
      .catch(() => {
        if (active)
          setMessage('Authentication status is unavailable. Reload to retry.');
      });
    return () => {
      active = false;
    };
  }, [auth, lifecycleRequest, onSignInSuccess]);

  async function run(action: () => Promise<void>, failure: string) {
    setMessage('');
    setBusy(true);
    try {
      await action();
    } catch {
      setMessage(failure);
    } finally {
      setBusy(false);
    }
  }

  function signIn() {
    return run(async () => {
      const result = await auth.getBackstageIdentity({ instantPopup: true });
      if (!result) throw new Error('AAP sign-in did not return an identity.');
      const profile = await auth.getProfile();
      const identity = UserIdentity.create({
        identity: result.identity,
        authApi: auth,
        profile,
      });
      if (status?.ready) {
        onSignInSuccess(identity);
      } else {
        setSignedIn({ identity, token: result.token });
      }
    }, 'We could not sign you in with Ansible Automation Platform. Please try again.');
  }

  function claim(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitted = credential;
    setCredential('');
    return run(async () => {
      await lifecycleRequest('/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credential: submitted }),
      });
      setStatus(await (await lifecycleRequest()).json());
    }, 'The recovery credential could not be claimed.');
  }

  return (
    <Page themeId="home">
      <Header title={config.getString('app.title')} />
      <Content>
        <Stack spacing={2} maxWidth={480}>
          {message && <Alert severity="error">{message}</Alert>}
          {!status && !message && (
            <Typography>Checking authentication status…</Typography>
          )}
          {status && !signedIn && (
            <Button variant="contained" disabled={busy} onClick={signIn}>
              Sign in with AAP
            </Button>
          )}
          {signedIn && (
            <>
              <Button
                variant="contained"
                disabled={busy || !signedIn.token}
                onClick={() =>
                  run(async () => {
                    await lifecycleRequest('/handoff', {
                      method: 'POST',
                      headers: { Authorization: `Bearer ${signedIn.token}` },
                    });
                    onSignInSuccess(signedIn.identity);
                  }, 'Setup could not be completed. Sign in with an AAP administrator who can edit Portal Settings.')
                }
              >
                Complete setup
              </Button>
              <Button
                disabled={busy}
                onClick={() => onSignInSuccess(signedIn.identity)}
              >
                Continue to portal
              </Button>
              <Button
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    setSignedIn(undefined);
                    await performAapLogout({
                      auth,
                      identity: signedIn.identity,
                      config,
                      errors,
                    });
                  }, 'Sign-out could not be completed.')
                }
              >
                Sign out
              </Button>
            </>
          )}
          {status &&
            !signedIn &&
            (status.recoveryAvailable ||
              status.recoveryClaimed ||
              !status.ready) && (
              <>
                <Typography component="h2" variant="h6">
                  Local recovery
                </Typography>
                {status.recoveryAvailable && (
                  <Stack component="form" spacing={2} onSubmit={claim}>
                    <TextField
                      label="Recovery credential"
                      type="password"
                      autoComplete="off"
                      required
                      inputProps={{ maxLength: 43 }}
                      value={credential}
                      onChange={event => setCredential(event.target.value)}
                    />
                    <Button type="submit" disabled={busy}>
                      Open recovery
                    </Button>
                  </Stack>
                )}
                {status.recoveryClaimed && (
                  <>
                    <Alert severity="info">
                      {status.ready
                        ? 'AAP handoff is complete.'
                        : 'AAP handoff is pending.'}{' '}
                      Use the deployment operator’s offline settings recovery
                      command to restore configuration.
                    </Alert>
                    <Button
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          await lifecycleRequest('/close', { method: 'POST' });
                          setStatus(await (await lifecycleRequest()).json());
                        }, 'Recovery could not be closed.')
                      }
                    >
                      Close recovery
                    </Button>
                  </>
                )}
                {!status.recoveryAvailable && !status.recoveryClaimed && (
                  <Typography>
                    Ask the deployment operator for a recovery credential.
                  </Typography>
                )}
              </>
            )}
        </Stack>
      </Content>
    </Page>
  );
}
