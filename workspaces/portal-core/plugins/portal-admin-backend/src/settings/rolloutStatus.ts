import type { HttpRouterService } from '@backstage/backend-plugin-api';
import type { AdminSettingsRestart } from '@ansible/portal-extension-common';
import express from 'express';
import type { RolloutState, RolloutTarget } from './rolloutStore';

export function mountRolloutReadiness(
  router: HttpRouterService,
  target: RolloutTarget,
  isReady: () => boolean,
) {
  const api = express.Router();
  api.get('/rollout/ready', (_request, response) => {
    const ready = isReady();
    response
      .set('Cache-Control', 'no-store')
      .status(ready ? 200 : 503)
      .json({ ready, ...target });
  });
  router.addAuthPolicy({ path: '/rollout/ready', allow: 'unauthenticated' });
  router.use(api as unknown as Parameters<typeof router.use>[0]);
}

export function rolloutRestart(
  row?: RolloutState,
): AdminSettingsRestart | undefined {
  if (!row?.candidate || row.state === 'idle') return undefined;
  return {
    revision: row.candidate,
    state: row.state === 'deploying' ? 'starting' : row.state,
  };
}
