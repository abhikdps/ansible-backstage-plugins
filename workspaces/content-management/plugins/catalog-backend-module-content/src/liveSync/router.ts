import type { HttpAuthService } from '@backstage/backend-plugin-api';
import { ConflictError, InputError } from '@backstage/errors';
import express, { type Router } from 'express';
import { InvalidSetupSettings } from '@ansible/portal-plugin-node';
import type { LiveSettingsSnapshot, Values } from '@ansible/portal-plugin-node';

export function createLiveSettingsRouter(
  path: string,
  service: {
    read(): Promise<LiveSettingsSnapshot>;
    save(
      expected: string,
      values: Values,
      actor: string,
    ): Promise<LiveSettingsSnapshot>;
  },
  httpAuth: HttpAuthService,
): Router {
  const router = express.Router();
  router.all(
    path,
    express.json({ limit: '32kb' }),
    async (request, response) => {
      response.set('Cache-Control', 'no-store');
      const credentials = await httpAuth.credentials(
        request as unknown as Parameters<typeof httpAuth.credentials>[0],
        { allow: ['service'] },
      );
      if (credentials.principal.subject !== 'plugin:portal-admin') {
        response.sendStatus(403);
        return;
      }
      if (request.method === 'GET') {
        response.json(await service.read());
        return;
      }
      if (request.method !== 'POST') {
        response.sendStatus(405);
        return;
      }
      const { expectedVersion, values, actor } = request.body ?? {};
      if (
        typeof expectedVersion !== 'string' ||
        typeof actor !== 'string' ||
        !values ||
        typeof values !== 'object' ||
        Array.isArray(values)
      ) {
        response.sendStatus(400);
        return;
      }
      try {
        response.json(await service.save(expectedVersion, values, actor));
      } catch (error) {
        if (
          error instanceof ConflictError ||
          error instanceof InputError ||
          error instanceof InvalidSetupSettings
        ) {
          response.sendStatus(error instanceof ConflictError ? 409 : 400);
          return;
        }
        throw error;
      }
    },
  );
  return router;
}
