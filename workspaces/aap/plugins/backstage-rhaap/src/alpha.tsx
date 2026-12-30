/*
 * Copyright 2026 The Ansible plugin Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 */

import {
  createFrontendPlugin,
  PageBlueprint,
  type FrontendPlugin,
} from '@backstage/frontend-plugin-api';
import {
  compatWrapper,
  convertLegacyRouteRef,
} from '@backstage/core-compat-api';
import {
  aapAutomationHubSettings,
  aapConnectionSettings,
  aapFeedbackSettings,
  aapIdentitySyncSettings,
  aapTemplateSyncSettings,
} from '@ansible/aap-common';
import { AdminSettingsBlueprint } from '@ansible/portal-extension-api/alpha';
import { AnsibleLogo } from './components/AnsibleLogo';
import { rootRouteRef } from './routes';

const ansiblePlugin: FrontendPlugin = createFrontendPlugin({
  pluginId: 'ansible',
  routes: {
    root: convertLegacyRouteRef(rootRouteRef),
  },
  extensions: [
    AdminSettingsBlueprint.make({
      name: 'aap-connection',
      params: { settings: aapConnectionSettings },
    }),
    AdminSettingsBlueprint.make({
      name: 'aap-identity-sync',
      params: { settings: aapIdentitySyncSettings },
    }),
    AdminSettingsBlueprint.make({
      name: 'aap-template-sync',
      params: { settings: aapTemplateSyncSettings },
    }),
    AdminSettingsBlueprint.make({
      name: 'automation-hub-shortcut',
      params: { settings: aapAutomationHubSettings },
    }),
    AdminSettingsBlueprint.make({
      name: 'feedback',
      params: { settings: aapFeedbackSettings },
    }),
    PageBlueprint.make({
      params: {
        path: '/ansible',
        title: 'Ansible',
        icon: <AnsibleLogo />,
        routeRef: convertLegacyRouteRef(rootRouteRef),
        noHeader: true,
        loader: async () => {
          const { AnsiblePage } = await import('./components/AnsiblePage');
          return compatWrapper(<AnsiblePage />);
        },
      },
    }),
  ],
});

export default ansiblePlugin;
