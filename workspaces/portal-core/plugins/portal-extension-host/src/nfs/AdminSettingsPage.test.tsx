import '@testing-library/jest-dom';
import { compatWrapper } from '@backstage/core-compat-api';
import { discoveryApiRef, fetchApiRef } from '@backstage/core-plugin-api';
import {
  createFrontendPlugin,
  PageBlueprint,
} from '@backstage/frontend-plugin-api';
import { mockApis, renderTestApp } from '@backstage/frontend-test-utils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { screen, waitFor } from '@testing-library/react';
import { AdminSettingsBlueprint } from '@ansible/portal-extension-api/alpha';
import { AdminSettingsPage } from './AdminSettingsPage';
import { createPortalContributionProvider } from './createPortalContributionProvider';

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
            category: 'Test',
            getOperationId: `${id}.settings.read`,
            saveOperationId: `${id}.settings.save`,
            schema: {
              type: 'object',
              properties: { url: { type: 'string', title: 'URL' } },
            },
          },
          ...(id === 'content' && {
            loadEditor: async () => () => <p>PAH editor</p>,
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
      params: {
        path: '/',
        loader: async () => compatWrapper(<AdminSettingsPage />),
      },
    }),
  ],
});

it.each(['enabled', 'disabled', 'absent'])(
  'keeps AAP available with the PAH contributor %s',
  async mode => {
    const fetch = jest.fn(
      async () =>
        ({
          ok: true,
          json: async () => ({
            revision: '1',
            pendingRestart: false,
            canEdit: true,
            values: { url: 'https://example.test' },
            fields: { url: { source: 'database', locked: false } },
          }),
        }) as Response,
    );

    await renderTestApp({
      features: [
        host,
        provider('aap'),
        ...(mode === 'absent'
          ? []
          : [provider('content', 'ansible.portal.settings.pah.enabled')]),
      ],
      apis: [
        mockApis.permission({ authorize: AuthorizeResult.ALLOW }),
        [discoveryApiRef, { getBaseUrl: async () => '/api/portal-admin' }],
        [fetchApiRef, { fetch }],
      ],
      config: {
        ansible: {
          portal: {
            settings: { enabled: true, pah: { enabled: mode === 'enabled' } },
          },
        },
      },
    });
    expect(
      await screen.findByRole('region', { name: 'aap settings' }),
    ).toBeInTheDocument();
    expect(await screen.findByRole('textbox', { name: 'URL' })).toHaveValue(
      'https://example.test',
    );
    await waitFor(() => {
      expect(Boolean(screen.queryByText('PAH editor'))).toBe(
        mode === 'enabled',
      );
      expect(Boolean(screen.queryByText('content settings'))).toBe(
        mode === 'enabled',
      );
      expect(fetch.mock.calls).toHaveLength(mode === 'enabled' ? 2 : 1);
    });
  },
);
