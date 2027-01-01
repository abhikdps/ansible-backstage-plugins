/** @jest-environment node */
import { ConfigReader } from '@backstage/config';
import {
  mockCredentials,
  mockServices,
  TestDatabases,
} from '@backstage/backend-test-utils';
import { readLiveOperatorSettings } from '@ansible/portal-plugin-node';
import express from 'express';
import request from 'supertest';
import { createPresentationSettingsRouter } from './presentationSettings';

jest.mock('@ansible/portal-plugin-node', () => ({
  ...jest.requireActual('@ansible/portal-plugin-node'),
  readLiveOperatorSettings: jest.fn(),
}));

const databases = TestDatabases.create({ ids: ['SQLITE_3'] });

it('migrates effective startup values and stores an approved shortcut by ID', async () => {
  const db = await databases.init('SQLITE_3');
  const approvals = {
    ansible: {
      automationHubSettings: {
        approvedEndpoints: [
          { id: 'team', label: 'Team hub', url: 'https://hub.example.test/' },
        ],
      },
    },
  };
  jest.mocked(readLiveOperatorSettings).mockResolvedValue({
    config: new ConfigReader(approvals),
    has: () => false,
  });
  const config = new ConfigReader({
    ansible: {
      feedback: { enabled: true },
      automationHub: { baseUrl: 'https://hub.example.test/' },
    },
  });
  const database = mockServices.database.mock({ getClient: async () => db });
  const httpAuth = mockServices.httpAuth.mock();
  httpAuth.credentials.mockImplementation(async (_req, options) =>
    options?.allow?.includes('service')
      ? mockCredentials.service('plugin:portal-admin')
      : mockCredentials.user('user:default/test'),
  );
  const app = express();
  const router = await createPresentationSettingsRouter({
    config,
    database,
    httpAuth,
  });
  app.use(router as unknown as express.RequestHandler);

  await request(app).get('/presentation-settings').expect(200, {
    feedbackEnabled: true,
    automationHubUrl: 'https://hub.example.test/',
  });
  const managed = await request(app)
    .get('/internal/live-settings/automation-hub')
    .expect(200);
  expect(managed.body.values).toEqual({ endpoint: 'team' });
  await request(app)
    .post('/internal/live-settings/automation-hub')
    .send({
      expectedVersion: managed.body.live.desiredVersion,
      values: { endpoint: 'https://unapproved.example.test/' },
      actor: 'test',
    })
    .expect(400);
  await request(app)
    .post('/internal/live-settings/automation-hub')
    .send({
      expectedVersion: managed.body.live.desiredVersion,
      values: {},
      actor: 'test',
    })
    .expect(200);
  await request(app).get('/presentation-settings').expect(200, {
    feedbackEnabled: true,
    automationHubUrl: null,
  });
});
