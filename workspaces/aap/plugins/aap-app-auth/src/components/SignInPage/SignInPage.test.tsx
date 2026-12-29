import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfigReader } from '@backstage/config';
import { configApiRef, discoveryApiRef } from '@backstage/core-plugin-api';
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { SignInPage } from './SignInPage';
import { AapAuthApiType, rhAapAuthApiRef } from '../../api';

describe('SignInPage', () => {
  const identity = {
    identity: {
      type: 'user' as const,
      userEntityRef: 'user:default/test-user',
      ownershipEntityRefs: ['user:default/test-user'],
    },
    token: 'test-token',
  };

  const createAuthApi = () =>
    ({
      getBackstageIdentity: jest.fn(),
      getProfile: jest.fn().mockResolvedValue({
        displayName: 'Test User',
      }),
    }) as unknown as jest.Mocked<AapAuthApiType>;

  const render = async (
    authApi: jest.Mocked<AapAuthApiType>,
    onSignInSuccess = jest.fn(),
    routeEntries?: string[],
    lifecycle = false,
    onboarding = false,
    sameTab = false,
  ) => {
    await renderInTestApp(
      <TestApiProvider
        apis={[
          [
            configApiRef,
            new ConfigReader({
              app: { title: 'Test Portal' },
              ansible: {
                portal: {
                  authLifecycle: { enabled: lifecycle, sameTab },
                  onboarding: { enabled: onboarding },
                },
              },
            }),
          ],
          [
            discoveryApiRef,
            {
              getBaseUrl: async (pluginId: string) =>
                `https://portal.test/api/${pluginId}`,
            },
          ],
          [rhAapAuthApiRef, authApi],
        ]}
      >
        <SignInPage onSignInSuccess={onSignInSuccess} />
      </TestApiProvider>,
      { routeEntries },
    );

    return { onSignInSuccess };
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(['setup', 'pending-restart'])(
    'links to the setup plugin from a card in the %s state',
    async state => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = jest
        .fn()
        .mockResolvedValue({ ok: true, json: async () => ({ state }) });
      try {
        const authApi = createAuthApi();
        await render(authApi, jest.fn(), undefined, true, true);
        const card = await screen.findByRole('region', {
          name: 'Portal setup',
        });
        expect(
          within(card).getByRole('link', { name: 'Open Portal setup' }),
        ).toHaveAttribute('href', 'https://portal.test/api/portal-admin/setup');
        expect(authApi.getBackstageIdentity).not.toHaveBeenCalled();
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );

  it('keeps the existing sign-in when setup is absent on a configured host', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404 });
    try {
      const authApi = createAuthApi();
      authApi.getBackstageIdentity.mockResolvedValue(identity);
      const { onSignInSuccess } = await render(
        authApi,
        jest.fn(),
        undefined,
        false,
        true,
      );
      await waitFor(() => expect(onSignInSuccess).toHaveBeenCalledTimes(1));
      expect(
        screen.queryByRole('link', { name: 'Open Portal setup' }),
      ).not.toBeInTheDocument();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('uses an existing session without starting another OAuth request', async () => {
    const authApi = createAuthApi();
    authApi.getBackstageIdentity.mockResolvedValue(identity);

    const { onSignInSuccess } = await render(authApi);

    await waitFor(() => expect(onSignInSuccess).toHaveBeenCalledTimes(1));
    expect(authApi.getBackstageIdentity).toHaveBeenCalledTimes(1);
    expect(authApi.getBackstageIdentity).toHaveBeenCalledWith({
      optional: true,
    });
    expect(screen.queryByText(/Login failed/i)).not.toBeInTheDocument();
  });

  it('shows an actionable message without exposing nonce details', async () => {
    const authApi = createAuthApi();
    const error = new Error('Auth response is missing cookie nonce');
    error.name = 'ProviderError token=secret session=internal.example.com';
    const consoleError = jest.spyOn(console, 'error').mockImplementation();
    authApi.getBackstageIdentity
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(error);

    try {
      const { onSignInSuccess } = await render(authApi);

      expect(
        await screen.findByText(
          'We could not sign you in with Ansible Automation Platform. Please try again.',
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText(/cookie nonce/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/rhaap-nonce/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/caused by.*Error/i)).not.toBeInTheDocument();
      expect(onSignInSuccess).not.toHaveBeenCalled();
      expect(authApi.getBackstageIdentity).toHaveBeenNthCalledWith(1, {
        optional: true,
      });
      expect(authApi.getBackstageIdentity).toHaveBeenNthCalledWith(2, {
        instantPopup: true,
      });
      expect(
        screen.getByRole('button', { name: 'Sign In' }),
      ).toBeInTheDocument();
      await waitFor(() =>
        expect(consoleError).toHaveBeenCalledWith(
          'Ansible Automation Platform sign-in failed.',
          'UnknownError',
        ),
      );
      expect(consoleError).not.toHaveBeenCalledWith(expect.anything(), error);
      expect(screen.queryByText(/Login failed/i)).not.toBeInTheDocument();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('allows retrying after an OAuth redirect error', async () => {
    const authApi = createAuthApi();
    const consoleError = jest.spyOn(console, 'error').mockImplementation();
    authApi.getBackstageIdentity
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(identity);

    try {
      const { onSignInSuccess } = await render(authApi, jest.fn(), [
        '/?error=access_denied&error_description=Login%20denied',
      ]);

      expect(
        await screen.findByText(
          'We could not sign you in with Ansible Automation Platform. Please try again.',
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText('access_denied')).not.toBeInTheDocument();
      expect(authApi.getBackstageIdentity).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(consoleError).toHaveBeenCalledWith(
          'Ansible Automation Platform sign-in failed.',
          'Error',
        ),
      );

      await userEvent.click(screen.getByRole('button', { name: 'Sign In' }));

      await waitFor(() => expect(onSignInSuccess).toHaveBeenCalledTimes(1));
      expect(authApi.getBackstageIdentity).toHaveBeenNthCalledWith(2, {
        instantPopup: true,
      });
      expect(consoleError).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  describe('Portal authentication handoff', () => {
    const response = (body: object) => ({ ok: true, json: async () => body });
    const base = 'https://portal.test/api/auth/rhaap/lifecycle';
    const originalFetch = globalThis.fetch;
    let fetchMock: jest.Mock;

    beforeEach(() => {
      fetchMock = jest.fn();
      globalThis.fetch = fetchMock;
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it('asks the operator to complete handoff after the OAuth callback', async () => {
      fetchMock.mockResolvedValueOnce(
        response({
          ready: false,
          recoveryAvailable: false,
          recoveryClaimed: false,
        }),
      );
      fetchMock.mockResolvedValueOnce(response({}));
      const authApi = createAuthApi();
      authApi.getBackstageIdentity.mockResolvedValue(identity);
      const { onSignInSuccess } = await render(
        authApi,
        jest.fn(),
        undefined,
        true,
      );

      const signIn = await screen.findByRole('button', {
        name: 'Sign in with AAP',
      });
      expect(authApi.getBackstageIdentity).not.toHaveBeenCalled();
      await userEvent.click(signIn);
      const aapCard = await screen.findByRole('region', { name: 'RH AAP' });
      const complete = within(aapCard).getByRole('button', {
        name: 'Complete setup',
      });
      expect(onSignInSuccess).not.toHaveBeenCalled();
      await userEvent.click(complete);
      await waitFor(() => expect(onSignInSuccess).toHaveBeenCalledTimes(1));
      expect(fetchMock).toHaveBeenCalledWith(`${base}/handoff`, {
        credentials: 'include',
        method: 'POST',
        headers: { Authorization: 'Bearer test-token' },
      });
    });

    it('completes same-tab handoff with the browser session identity', async () => {
      fetchMock
        .mockResolvedValueOnce(response({ ready: false }))
        .mockResolvedValueOnce(response({}));
      const authApi = createAuthApi();
      authApi.getBackstageIdentity.mockResolvedValue(identity);
      const { onSignInSuccess } = await render(
        authApi,
        jest.fn(),
        ['/?aap-sign-in=returned'],
        true,
        false,
        true,
      );

      const complete = await screen.findByRole('button', {
        name: 'Complete setup',
      });
      expect(authApi.getBackstageIdentity).toHaveBeenCalledTimes(1);
      expect(authApi.getBackstageIdentity).toHaveBeenCalledWith({
        optional: true,
      });
      expect(authApi.getProfile).not.toHaveBeenCalled();
      expect(onSignInSuccess).not.toHaveBeenCalled();
      await userEvent.click(complete);
      expect(fetchMock).toHaveBeenCalledWith(`${base}/handoff`, {
        credentials: 'include',
        method: 'POST',
        headers: { Authorization: 'Bearer test-token' },
      });
      await waitFor(() => expect(onSignInSuccess).toHaveBeenCalledTimes(1));
    });

    it('offers a retry after a failed same-tab callback', async () => {
      fetchMock.mockResolvedValueOnce(response({ ready: false }));
      const authApi = createAuthApi();
      const { onSignInSuccess } = await render(
        authApi,
        jest.fn(),
        ['/?aap-sign-in=failed'],
        true,
        false,
        true,
      );

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'We could not sign you in with Ansible Automation Platform.',
      );
      expect(
        screen.getByRole('button', { name: 'Sign in with AAP' }),
      ).toBeEnabled();
      expect(authApi.getBackstageIdentity).not.toHaveBeenCalled();
      expect(onSignInSuccess).not.toHaveBeenCalled();
    });

    it('shows an explicit sign-in action after logout without starting a popup', async () => {
      fetchMock.mockResolvedValue(
        response({
          ready: true,
          recoveryAvailable: false,
          recoveryClaimed: false,
        }),
      );
      const authApi = createAuthApi();
      authApi.getBackstageIdentity
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(identity);
      const { onSignInSuccess } = await render(
        authApi,
        jest.fn(),
        undefined,
        true,
      );

      const aapCard = await screen.findByRole('region', { name: 'RH AAP' });
      const signIn = within(aapCard).getByRole('button', {
        name: 'Sign in with AAP',
      });
      expect(
        screen.queryByRole('region', { name: 'Local recovery' }),
      ).not.toBeInTheDocument();
      expect(authApi.getBackstageIdentity).toHaveBeenCalledTimes(1);
      expect(authApi.getBackstageIdentity).toHaveBeenCalledWith({
        optional: true,
      });
      expect(onSignInSuccess).not.toHaveBeenCalled();
      await userEvent.click(signIn);
      await waitFor(() => expect(onSignInSuccess).toHaveBeenCalledTimes(1));
      expect(authApi.getBackstageIdentity).toHaveBeenLastCalledWith({
        instantPopup: true,
      });
    });

    it('reconnects to the sign-in lifecycle after a temporary backend outage', async () => {
      fetchMock.mockResolvedValueOnce({ ok: false, status: 503 });
      fetchMock.mockResolvedValueOnce(
        response({
          ready: false,
          recoveryAvailable: false,
          recoveryClaimed: false,
        }),
      );
      const authApi = createAuthApi();
      await render(authApi, jest.fn(), undefined, true);

      expect(
        await screen.findByRole(
          'button',
          { name: 'Sign in with AAP' },
          { timeout: 3000 },
        ),
      ).toBeVisible();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(authApi.getBackstageIdentity).not.toHaveBeenCalled();
    });

    it('leaves the setup entry when the Portal reports that it is running', async () => {
      fetchMock.mockResolvedValueOnce(response({ state: 'pending-restart' }));
      fetchMock.mockResolvedValueOnce(response({ state: 'running' }));
      fetchMock.mockResolvedValueOnce(
        response({
          ready: false,
          recoveryAvailable: false,
          recoveryClaimed: false,
        }),
      );
      await render(createAuthApi(), jest.fn(), undefined, true, true);

      expect(
        await screen.findByRole('link', { name: 'Open Portal setup' }),
      ).toBeVisible();
      expect(
        await screen.findByRole(
          'button',
          { name: 'Sign in with AAP' },
          { timeout: 3000 },
        ),
      ).toBeVisible();
      expect(
        screen.queryByRole('link', { name: 'Open Portal setup' }),
      ).not.toBeInTheDocument();
    });

    it('opens recovery without supplying a Backstage identity', async () => {
      fetchMock.mockResolvedValueOnce(
        response({
          ready: false,
          recoveryAvailable: true,
          recoveryClaimed: false,
        }),
      );
      fetchMock.mockResolvedValueOnce(response({}));
      fetchMock.mockResolvedValueOnce(
        response({
          ready: false,
          recoveryAvailable: false,
          recoveryClaimed: true,
        }),
      );
      const authApi = createAuthApi();
      const { onSignInSuccess } = await render(
        authApi,
        jest.fn(),
        undefined,
        true,
      );

      const recovery = await screen.findByRole('region', {
        name: 'Local recovery',
      });
      await userEvent.type(
        within(recovery).getByLabelText(/Recovery credential/),
        'fixture-secret',
      );
      await userEvent.click(
        within(recovery).getByRole('button', { name: 'Open recovery' }),
      );
      expect(
        await screen.findByRole('button', { name: 'Close recovery' }),
      ).toBeVisible();
      expect(authApi.getBackstageIdentity).not.toHaveBeenCalled();
      expect(onSignInSuccess).not.toHaveBeenCalled();
    });
  });
});
