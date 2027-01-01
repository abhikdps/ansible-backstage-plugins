import type {
  DatabaseService,
  HttpAuthService,
} from '@backstage/backend-plugin-api';
import type { Config } from '@backstage/config';
import { automationHubPolicy } from '@ansible/aap-node/setupSettings';
import {
  aapAutomationHubSettings,
  aapFeedbackPath,
  aapFeedbackSettings,
  aapLiveAutomationHubPath,
  aapLiveFeedbackPath,
  aapPresentationSettingsPath,
  automationHubShortcutPath,
  type AapPresentationSettings,
} from '@ansible/aap-common';
import {
  booleanLiveValues,
  createLiveSettingsRouter,
  createLiveSettingsStore,
  parsePublicHttpsUrl,
  readLiveOperatorSettings,
} from '@ansible/portal-plugin-node';
import Router from 'express-promise-router';

export async function createPresentationSettingsRouter({
  config,
  database,
  httpAuth,
}: {
  config: Config;
  database: DatabaseService;
  httpAuth: HttpAuthService;
}) {
  const operator = await readLiveOperatorSettings();
  const hubPolicy = automationHubPolicy(operator.config);
  const feedbackLocked = operator.has(aapFeedbackPath);
  const hubLocked = operator.has(automationHubShortcutPath);
  const store = await createLiveSettingsStore(database);
  const feedback = await store.section({
    id: aapFeedbackSettings.id,
    locked: feedbackLocked,
    ...booleanLiveValues(
      'enabled',
      feedbackLocked ? undefined : config.getOptionalBoolean(aapFeedbackPath),
    ),
  });
  const selected = hubLocked
    ? undefined
    : hubPolicy.selection(config.getOptionalString(automationHubShortcutPath));
  const hub = await store.section({
    id: aapAutomationHubSettings.id,
    locked: hubLocked,
    seed: selected === undefined ? {} : { endpoint: selected },
    accepts: values =>
      Object.entries(values).every(
        ([key, value]) => key === 'endpoint' && hubPolicy.accepts(value),
      ),
  });

  const router = Router();
  router.use(createLiveSettingsRouter(aapLiveFeedbackPath, feedback, httpAuth));
  router.use(createLiveSettingsRouter(aapLiveAutomationHubPath, hub, httpAuth));
  router.get(aapPresentationSettingsPath, async (req, res) => {
    await httpAuth.credentials(
      req as unknown as Parameters<typeof httpAuth.credentials>[0],
      { allow: ['user'] },
    );
    const [feedbackSetting, hubSetting] = await Promise.all([
      feedback.read(),
      hub.read(),
    ]);
    const feedbackEnabled = feedbackLocked
      ? (operator.config.getOptionalBoolean(aapFeedbackPath) ?? false)
      : feedbackSetting.values.enabled === true;
    const automationHubUrl = hubLocked
      ? parsePublicHttpsUrl(
          operator.config.getOptionalString(automationHubShortcutPath),
        )?.href
      : hubPolicy.endpoint(hubSetting.values.endpoint);
    const settings: AapPresentationSettings = {
      feedbackEnabled,
      automationHubUrl: automationHubUrl ?? null,
    };
    res.setHeader('Cache-Control', 'no-store');
    res.json(settings);
  });
  return router;
}
