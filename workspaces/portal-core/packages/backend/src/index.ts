/*
 * Hi!
 *
 * Note that this is an EXAMPLE Backstage backend. Please check the README.
 *
 * Happy hacking!
 */

import { createBackend } from '@backstage/backend-defaults';

import portalFeatures from './portalFeatures';
import {
  createPortalBootFactory,
  createPortalAdminPlugin,
  portalRootConfigFactory,
  verifyPortalSettings,
} from '@ansible/portal-admin-backend';
import { portalSettingsRegistration } from './settingsComposition';

const backend = createBackend();
backend.add(createPortalBootFactory(portalSettingsRegistration));
backend.add(portalRootConfigFactory);
backend.add(portalFeatures);
backend.add(createPortalAdminPlugin(portalSettingsRegistration));
backend.add(verifyPortalSettings);
backend.start();
