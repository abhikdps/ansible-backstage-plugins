/*
 * Hi!
 *
 * Note that this is an EXAMPLE Backstage backend. Please check the README.
 *
 * Happy hacking!
 */

import { createBackend } from '@backstage/backend-defaults';

import portalFeatures from './portalFeatures';

const backend = createBackend();
backend.add(portalFeatures);
backend.start();
