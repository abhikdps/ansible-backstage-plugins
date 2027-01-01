import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Content,
  ContentHeader,
  Header,
  InfoCard,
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
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { rhAapAuthApiRef } from '../../api';
import { performAapLogout } from '../../logout';

type LifecycleStatus = {
  ready: boolean;
  recoveryAvailable: boolean;
  recoveryClaimed: boolean;
};

const signInFailure =
  'We could not sign you in with Ansible Automation Platform. Please try again.';
const returnPathKey = 'ansible.portal.aapReturnPath';
const cardLayout = { flex: '1 1 300px', maxWidth: 400, minWidth: 0 };

function rememberReturnPath(url: URL) {
  url.searchParams.delete('aap-sign-in');
  try {
    sessionStorage.setItem(returnPathKey, url.href);
  } catch {
    // The fixed Portal callback is the fallback if storage is unavailable.
  }
}

function takeReturnPath(fallback: URL) {
  let target = fallback;
  try {
    const stored = sessionStorage.getItem(returnPathKey);
    sessionStorage.removeItem(returnPathKey);
    if (stored) {
      const candidate = new URL(stored);
      if (
        candidate.origin === fallback.origin &&
        !candidate.pathname.startsWith('//')
      ) {
        target = candidate;
      }
    }
  } catch {
    // Use the fixed Portal callback if storage is unavailable.
  }
  target.searchParams.delete('aap-sign-in');
  return `${target.pathname}${target.search}${target.hash}`;
}

export function LifecycleSignInPage({ onSignInSuccess }: SignInPageProps) {
  const auth = useApi(rhAapAuthApiRef);
  const config = useApi(configApiRef);
  const errors = useApi(errorApiRef);
  const discovery = useApi(discoveryApiRef);
  const sameTab =
    config.getOptionalBoolean('ansible.portal.authLifecycle.sameTab') ?? false;
  const [searchParams] = useSearchParams();
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const redirectResult = sameTab ? searchParams.get('aap-sign-in') : null;
  const [status, setStatus] = useState<LifecycleStatus>();
  const [signedIn, setSignedIn] = useState<{
    identity: IdentityApi;
    token?: string;
  }>();
  const [credential, setCredential] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [showLoading, setShowLoading] = useState(false);

  useEffect(() => {
    const timeout = window.setTimeout(() => setShowLoading(true), 400);
    return () => window.clearTimeout(timeout);
  }, []);

  const finishSignIn = useCallback(
    (identity: IdentityApi) => {
      if (redirectResult === 'returned') {
        const fallback = new URL(window.location.href);
        navigate(takeReturnPath(fallback), { replace: true });
      }
      onSignInSuccess(identity);
    },
    [navigate, onSignInSuccess, redirectResult],
  );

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
    const controller = new AbortController();
    const deadline = Date.now() + 400_000;
    let retry: ReturnType<typeof setTimeout>;
    async function checkStatus() {
      try {
        const response = await lifecycleRequest('', {
          signal: controller.signal,
        });
        const value: LifecycleStatus = await response.json();
        if (controller.signal.aborted) return;
        if (
          !value.recoveryClaimed &&
          (value.ready || redirectResult === 'returned')
        ) {
          // An existing browser session can survive navigation. An optional lookup
          // never starts an OAuth popup for a signed-out user.
          const existing = await auth
            .getBackstageIdentity({ optional: true })
            .catch(() => undefined);
          if (existing && !controller.signal.aborted) {
            if (!value.ready) {
              // Use the exact token bound during the callback's browser refresh.
              setSignedIn({
                identity: UserIdentity.create({
                  authApi: auth,
                  identity: existing.identity,
                }),
                token: existing.token,
              });
              setStatus(value);
              return;
            }
            const profile = await auth
              .getProfile({ optional: true })
              .catch(() => undefined);
            if (!controller.signal.aborted)
              finishSignIn(
                UserIdentity.create({
                  authApi: auth,
                  identity: existing.identity,
                  profile,
                }),
              );
            return;
          }
        }
        if (!controller.signal.aborted) {
          if (redirectResult === 'failed' || redirectResult === 'returned')
            setMessage(signInFailure);
          setStatus(value);
        }
      } catch {
        if (controller.signal.aborted) return;
        if (Date.now() >= deadline) {
          setMessage('Authentication status is unavailable. Reload to retry.');
          return;
        }
        retry = setTimeout(() => void checkStatus(), 1000);
      }
    }
    void checkStatus();
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [auth, finishSignIn, lifecycleRequest, redirectResult]);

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
      if (sameTab) {
        const base = await discovery.getBaseUrl('auth');
        const start = new URL(`${base}/rhaap/start`);
        start.search = new URLSearchParams({
          env: config.getOptionalString('auth.environment') ?? 'development',
          flow: 'redirect',
          origin: window.location.origin,
          scope: 'read write',
        }).toString();
        const returnPath = new URL(window.location.origin);
        Object.assign(returnPath, { pathname, search, hash });
        rememberReturnPath(returnPath);
        window.location.assign(start.href);
        return;
      }
      const result = await auth.getBackstageIdentity({ instantPopup: true });
      if (!result) throw new Error('AAP sign-in did not return an identity.');
      const profile = await auth.getProfile();
      const identity = UserIdentity.create({
        identity: result.identity,
        authApi: auth,
        profile,
      });
      if (status?.ready) {
        finishSignIn(identity);
      } else {
        setSignedIn({ identity, token: result.token });
      }
    }, signInFailure);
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

  function completeSetup() {
    if (!signedIn?.token) return;
    void run(async () => {
      await lifecycleRequest('/handoff', {
        method: 'POST',
        headers: { Authorization: `Bearer ${signedIn.token}` },
      });
      finishSignIn(signedIn.identity);
    }, 'Setup could not be completed. Sign in with an AAP administrator who can edit Portal Settings.');
  }

  function signOut() {
    if (!signedIn) return;
    void run(async () => {
      setSignedIn(undefined);
      await performAapLogout({
        auth,
        identity: signedIn.identity,
        config,
        errors,
      });
    }, 'Sign-out could not be completed.');
  }

  const signInDescription = status?.ready
    ? 'Use your Ansible Automation Platform account.'
    : 'Sign in with an AAP administrator to verify this Portal’s AAP OAuth connection.';
  const showRecovery =
    status &&
    !signedIn &&
    (status.recoveryAvailable || status.recoveryClaimed || !status.ready);

  if (!status && !message) {
    return showLoading ? (
      <progress aria-label="Restoring Portal session" />
    ) : null;
  }

  return (
    <Page themeId="home">
      <Header title={config.getString('app.title')} />
      <Content>
        <Stack spacing={2} maxWidth={820} mx="auto">
          <ContentHeader
            title={signedIn ? 'Verify the AAP connection' : 'Sign in'}
            textAlign="center"
          />
          {message && <Alert severity="error">{message}</Alert>}
          <Box display="flex" flexWrap="wrap" justifyContent="center" gap={2}>
            {(status || signedIn) && (
              <Box
                component="section"
                aria-labelledby="aap-card-title"
                sx={cardLayout}
              >
                <InfoCard
                  title="RH AAP"
                  titleTypographyProps={{
                    component: 'h3',
                    id: 'aap-card-title',
                  }}
                  variant="fullHeight"
                  actions={
                    <Stack
                      direction="row"
                      justifyContent="flex-end"
                      flexWrap="wrap"
                      gap={1}
                      width="100%"
                    >
                      {signedIn ? (
                        <>
                          <Button disabled={busy} onClick={signOut}>
                            Sign out
                          </Button>
                          <Button
                            disabled={busy}
                            onClick={() => finishSignIn(signedIn.identity)}
                          >
                            Continue to portal
                          </Button>
                          <Button
                            variant="contained"
                            disabled={busy || !signedIn.token}
                            onClick={completeSetup}
                          >
                            Complete setup
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="outlined"
                          disabled={busy}
                          onClick={signIn}
                        >
                          Sign in with AAP
                        </Button>
                      )}
                    </Stack>
                  }
                >
                  <Typography>
                    {signedIn
                      ? 'Complete setup to verify this Portal’s AAP OAuth connection.'
                      : signInDescription}
                  </Typography>
                </InfoCard>
              </Box>
            )}
            {showRecovery && (
              <Box
                component="section"
                aria-labelledby="recovery-card-title"
                sx={cardLayout}
              >
                <InfoCard
                  title="Local recovery"
                  titleTypographyProps={{
                    component: 'h3',
                    id: 'recovery-card-title',
                  }}
                  variant="fullHeight"
                >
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
                    <Stack spacing={2}>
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
                            await lifecycleRequest('/close', {
                              method: 'POST',
                            });
                            setStatus(await (await lifecycleRequest()).json());
                          }, 'Recovery could not be closed.')
                        }
                      >
                        Close recovery
                      </Button>
                    </Stack>
                  )}
                  {!status.recoveryAvailable && !status.recoveryClaimed && (
                    <Typography>
                      Ask the deployment operator for a recovery credential.
                    </Typography>
                  )}
                </InfoCard>
              </Box>
            )}
          </Box>
        </Stack>
      </Content>
    </Page>
  );
}
