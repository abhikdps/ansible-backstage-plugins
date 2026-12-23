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
  portalBootFactory,
  portalRootConfigFactory,
  verifyPortalSettings,
} from './settings/bootstrap';

const backend = createBackend();
backend.add(portalBootFactory);
backend.add(portalRootConfigFactory);
backend.add(portalFeatures);
backend.add(verifyPortalSettings);
backend.start();
