import '@testing-library/jest-dom';
import { compatWrapper } from '@backstage/core-compat-api';
import { discoveryApiRef, fetchApiRef } from '@backstage/core-plugin-api';
import {
  createFrontendPlugin,
  PageBlueprint,
} from '@backstage/frontend-plugin-api';
import { mockApis, renderTestApp } from '@backstage/frontend-test-utils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import {
  AdminSettingsBlueprint,
  PageAccessBlueprint,
  portalSettingsReadPermission,
  type AdminSettingsApply,
} from '@ansible/portal-extension-api/alpha';
import { AdminSettingsPage } from './AdminSettingsPage';
import { createPortalContributionProvider } from './createPortalContributionProvider';

const loadPahEditor = jest.fn(async () => () => <p>PAH editor</p>);
const testCategories = new Map([
  ['aap', 'Connections'],
  ['content', 'Sync Settings'],
]);

const provider = (id: string, enabledByConfig?: string) =>
  createFrontendPlugin({
    pluginId: id,
    extensions: [
      AdminSettingsBlueprint.make({
        name: 'settings',
        params: {
          enabledByConfig,
          settings: {
            id: `${id}.settings`,
            title: `${id} settings`,
            category: testCategories.get(id) ?? 'Other settings',
            getOperationId: `${id}.settings.read`,
            saveOperationId: `${id}.settings.save`,
            schema: {
              type: 'object',
              properties: { url: { type: 'string', title: 'URL' } },
            },
          },
          ...(id === 'content' && {
            loadEditor: loadPahEditor,
          }),
        },
      }),
    ],
  });
const host = createFrontendPlugin({
  pluginId: 'portal',
  extensions: [
    createPortalContributionProvider(),
    PageBlueprint.make({
      name: 'admin-settings',
      params: {
        path: '/admin/settings',
        loader: async () => compatWrapper(<AdminSettingsPage />),
      },
    }),
    PageAccessBlueprint.make({
      name: 'admin-settings',
      params: {
        page: 'page:portal/admin-settings',
        authorization: {
          type: 'permission',
          requirement: portalSettingsReadPermission,
        },
      },
    }),
  ],
});

beforeEach(() => loadPahEditor.mockClear());

async function renderSettings({
  mode = 'enabled',
  section,
  authorized = true,
  canEdit = true,
  includeAnotherOwner = false,
  apply,
}: {
  mode?: string;
  section?: string;
  authorized?: boolean;
  canEdit?: boolean;
  includeAnotherOwner?: boolean;
  apply?: AdminSettingsApply;
}) {
  const fetch = jest.fn(
    async (input: RequestInfo | URL, _options?: RequestInit) => {
      const url = String(input);
      const json = (body: object | undefined) =>
        ({ ok: true, json: async () => body }) as Response;
      if (url.endsWith('/preview')) return json(apply);
      if (url.endsWith('.save')) {
        return json({ revision: '2', pendingRestart: apply?.mode !== 'live' });
      }
      return json({
        revision: '1',
        pendingRestart: false,
        canEdit,
        supportsApplyPreview: Boolean(apply),
        values: { url: 'https://example.test' },
        fields: { url: { source: 'database', locked: false } },
      });
    },
  );
  await renderTestApp({
    initialRouteEntries: [
      `/admin/settings${section ? `?section=${section}` : ''}`,
    ],
    features: [
      host,
      ...(mode === 'absent'
        ? []
        : [provider('content', 'example.visibility.enabled')]),
      provider('aap'),
      ...(includeAnotherOwner ? [provider('independent')] : []),
    ],
    apis: [
      mockApis.permission({
        authorize: authorized ? AuthorizeResult.ALLOW : AuthorizeResult.DENY,
      }),
      [discoveryApiRef, { getBaseUrl: async () => '/api/portal-admin' }],
      [fetchApiRef, { fetch }],
    ],
    config: {
      example: { visibility: { enabled: mode === 'enabled' } },
      ansible: {
        portal: {
          settings: { enabled: true },
        },
      },
    },
  });
  return fetch;
}

it.each(['enabled', 'disabled', 'absent'])(
  'keeps AAP available with the PAH contributor %s',
  async mode => {
    const fetch = await renderSettings({ mode });
    expect(
      await screen.findByRole('region', { name: 'aap settings' }),
    ).toBeInTheDocument();
    expect(await screen.findByRole('textbox', { name: 'URL' })).toHaveValue(
      'https://example.test',
    );
    expect(
      Boolean(screen.queryByRole('link', { name: 'content settings' })),
    ).toBe(mode === 'enabled');
    expect(loadPahEditor).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it('selects one editor from a deep link and loads another only on navigation', async () => {
  const fetch = await renderSettings({ section: 'content.settings' });
  expect(await screen.findByText('PAH editor')).toBeInTheDocument();
  expect(
    screen.getByRole('link', { name: 'content settings' }),
  ).toHaveAttribute('aria-current', 'page');
  expect(loadPahEditor).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/portal-admin/settings/content.settings.read',
    expect.anything(),
  );

  fireEvent.click(screen.getByRole('link', { name: 'aap settings' }));
  expect(
    await screen.findByRole('textbox', { name: 'URL' }),
  ).toBeInTheDocument();
  expect(screen.queryByText('PAH editor')).not.toBeInTheDocument();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/portal-admin/settings/aap.settings.read',
    expect.anything(),
  );
});

it.each(['disabled', 'absent'])(
  'handles a direct link to a %s contributor',
  async mode => {
    const fetch = await renderSettings({ mode, section: 'content.settings' });
    expect(
      await screen.findByText(/This configuration section is unavailable/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'aap settings' }),
    ).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
    expect(loadPahEditor).not.toHaveBeenCalled();
  },
);

it('blocks a direct link when read permission is denied', async () => {
  const fetch = await renderSettings({
    authorized: false,
    section: 'content.settings',
  });
  expect(
    await screen.findByText(/Portal configuration unavailable/),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole('navigation', { name: 'Configuration sections' }),
  ).not.toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
  expect(loadPahEditor).not.toHaveBeenCalled();
});

it('shows a read-only form on a direct link without update permission', async () => {
  const fetch = await renderSettings({
    canEdit: false,
    section: 'aap.settings',
  });
  expect(await screen.findByRole('textbox', { name: 'URL' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('keeps a draft when returning to the Portal tab', async () => {
  const fetch = await renderSettings({});
  const url = await screen.findByRole('textbox', { name: 'URL' });
  fireEvent.change(url, { target: { value: 'https://draft.example.test' } });
  fireEvent.focus(window);
  expect(screen.getByRole('textbox', { name: 'URL' })).toHaveValue(
    'https://draft.example.test',
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('filters sections without replacing the current editor', async () => {
  const fetch = await renderSettings({ section: 'aap.settings' });
  const navigation = await screen.findByRole('navigation', {
    name: 'Configuration sections',
  });
  const search = within(navigation).getByRole('searchbox', {
    name: 'Find a section',
  });
  const url = await screen.findByRole('textbox', { name: 'URL' });
  fireEvent.change(url, { target: { value: 'https://draft.example.test' } });
  fireEvent.change(search, { target: { value: 'sync settings' } });
  expect(
    within(navigation).getByRole('link', { name: 'content settings' }),
  ).toBeVisible();
  expect(
    within(navigation).queryByRole('link', { name: 'aap settings' }),
  ).not.toBeInTheDocument();
  expect(url).toHaveValue('https://draft.example.test');
  expect(fetch).toHaveBeenCalledTimes(1);

  fireEvent.change(search, { target: { value: 'no match' } });
  expect(within(navigation).getByRole('status')).toHaveTextContent(
    'No matching sections',
  );
});

it('asks a generic restart question and preserves the draft on cancel', async () => {
  const fetch = await renderSettings({
    includeAnotherOwner: true,
    section: 'independent.settings',
    apply: { mode: 'automatic-restart' },
  });
  const url = await screen.findByRole('textbox', { name: 'URL' });
  fireEvent.change(url, { target: { value: 'https://changed.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  const dialog = await screen.findByRole('dialog', {
    name: 'Restart Portal to apply these changes?',
  });
  expect(dialog).not.toHaveTextContent(/AAP|sign in/);
  await waitFor(() =>
    expect(
      within(dialog).getByRole('button', { name: 'Cancel' }),
    ).toHaveFocus(),
  );
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    '/api/portal-admin/settings/independent.settings.read',
    '/api/portal-admin/settings/independent.settings.save/preview',
  ]);

  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() =>
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
  );
  expect(url).toHaveValue('https://changed.example.test');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('saves the reviewed edit once and displays generic sign-in guidance when required', async () => {
  const fetch = await renderSettings({
    apply: { mode: 'automatic-restart', requiresSignIn: true },
  });
  fireEvent.change(await screen.findByRole('textbox', { name: 'URL' }), {
    target: { value: 'https://changed.example.test' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent(
    'You’ll need to sign in again after the restart.',
  );
  expect(dialog).not.toHaveTextContent(/AAP/);
  const confirm = within(dialog).getByRole('button', {
    name: 'Save and restart',
  });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(
    await screen.findByText('Settings saved. The Portal will restart.'),
  ).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fetch.mock.calls[2][0]).toBe(
    '/api/portal-admin/settings/aap.settings.save',
  );
  expect(JSON.parse(fetch.mock.calls[2][1]?.body as string)).toEqual({
    expectedRevision: '1',
    patch: { url: 'https://changed.example.test' },
    restartConfirmed: true,
  });
});

it.each(['manual-restart', 'live'] as const)(
  'saves %s changes without a restart dialog',
  async mode => {
    const fetch = await renderSettings({ apply: { mode } });
    fireEvent.change(await screen.findByRole('textbox', { name: 'URL' }), {
      target: { value: 'https://changed.example.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(
      JSON.parse(fetch.mock.calls[2][1]?.body as string),
    ).not.toHaveProperty('restartConfirmed');
  },
);

it('discovers another owner by category and stable ID without a host registration change', async () => {
  const fetch = await renderSettings({
    includeAnotherOwner: true,
    section: 'independent.settings',
  });
  const navigation = await screen.findByRole('navigation', {
    name: 'Configuration sections',
  });
  expect(within(navigation).getByText('Other settings')).toBeInTheDocument();
  expect(
    await screen.findByRole('region', { name: 'independent settings' }),
  ).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/portal-admin/settings/independent.settings.read',
    expect.anything(),
  );
});
