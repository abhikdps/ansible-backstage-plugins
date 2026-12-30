import {
  ConfigReader,
  type JsonObject,
  type JsonValue,
} from '@backstage/config';
import type {
  SettingsAdminContext,
  SettingsRevision,
} from '@ansible/portal-plugin-node';
import { aapSettingsOwner } from './index';

const templateId = 'ansible.aap-template-sync';
const identityId = 'ansible.aap-identity-sync';

function setup(root: 'aap' | 'rhaap', locked = false) {
  const provider = `catalog.providers.${root}.development`;
  const scope = { orgs: ['Engineering', 'Platform'], multiOrgEnabled: true };
  const document: SettingsRevision = {
    version: 2,
    aap: { opaque: 'old-connection-record' },
    identity: scope,
    setupContributions: {
      [identityId]: {
        version: 1,
        values: { enabled: true, frequency: 30, timeout: 10 },
      },
      [templateId]: {
        version: 1,
        values: {
          enabled: true,
          frequency: 31,
          timeout: 9,
          labels: 'old',
          surveyEnabled: 'with',
        },
      },
    },
  };
  const operator = {
    catalog: {
      providers: {
        [root]: {
          development: {
            ...(locked && {
              sync: {
                jobTemplates: {
                  schedule: {
                    frequency: { minutes: 90 },
                    timeout: { minutes: 5 },
                  },
                },
              },
            }),
          },
        },
      },
    },
  };
  const field: SettingsAdminContext['field'] = paths =>
    locked && paths.includes(`${provider}.sync.jobTemplates.schedule`)
      ? { source: 'file', locked: true }
      : { source: 'database', locked: false };
  const owner = aapSettingsOwner({
    config: new ConfigReader(operator),
    environment: 'development',
    localDev: true,
    field,
  })!;
  const [identity, templates] = owner.sections.slice(-2);
  const [identityAdmin, templateAdmin] = owner.admin!.slice(-2);
  function effective(revision: SettingsRevision) {
    const idData = revision.setupContributions?.[identityId].values ?? {};
    const templateData = revision.setupContributions?.[templateId].values ?? {};
    const template = locked
      ? { ...templateData, frequency: undefined, timeout: undefined }
      : templateData;
    const projected = [
      ...identity.project(idData),
      ...templates.project(template),
    ].map(([path, value]): { context: string; data: JsonObject } => {
      const [first, ...parts] = path.split('.');
      return {
        context: 'revision',
        data: {
          [first]: parts.reduceRight<JsonValue>(
            (child, key) => ({ [key]: child }),
            value as JsonValue,
          ),
        },
      };
    });
    return ConfigReader.fromConfigs([
      ...projected,
      { context: 'file', data: operator },
      {
        context: 'identity scope',
        data: {
          catalog: {
            providers: { [root]: { development: scope } },
          },
        },
      },
    ]);
  }
  const context: SettingsAdminContext = { document, effective, field };
  return {
    context,
    identity,
    templates,
    identityAdmin,
    templateAdmin,
    provider,
  };
}

it.each(['aap', 'rhaap'] as const)(
  'reads and updates the existing sync sections using the %s root',
  root => {
    const {
      context,
      identity,
      templates,
      identityAdmin,
      templateAdmin,
      provider,
    } = setup(root);
    expect(identityAdmin.read(context)).toMatchObject({
      values: {
        enabled: true,
        frequency: 30,
        timeout: 10,
        organizations: 'engineering, platform',
        identityMode: 'Multi-organization',
      },
      fields: {
        enabled: { locked: true },
        organizations: { locked: true },
        identityMode: { locked: true },
      },
    });
    expect(() => identityAdmin.update(context, { enabled: false })).toThrow(
      'editable AAP',
    );
    expect(() =>
      identityAdmin.update(context, { organizations: 'new' }),
    ).toThrow('editable AAP');
    const updated = identityAdmin.update(context, { frequency: 40 });
    expect(updated.identity).toEqual(context.document.identity);
    expect(updated.aap).toEqual(context.document.aap);
    expect(
      identity.project(updated.setupContributions![identityId].values),
    ).toContainEqual([
      `${provider}.sync.orgsUsersTeams.schedule`,
      { frequency: { minutes: 40 }, timeout: { minutes: 10 } },
    ]);
    const noSurvey = templateAdmin.update(
      { ...context, document: updated },
      {
        labels: '',
        excludeLabels: 'internal, restricted',
        surveyEnabled: 'all',
      },
    );
    expect(noSurvey.setupContributions?.[identityId]).toEqual(
      updated.setupContributions?.[identityId],
    );
    const { values } = noSurvey.setupContributions![templateId];
    const output = templates.project(values);
    expect(output.some(([path]) => path.endsWith('.surveyEnabled'))).toBe(
      false,
    );
    expect(output).toContainEqual([`${provider}.sync.jobTemplates.labels`, []]);
    expect(output).toContainEqual([
      `${provider}.sync.jobTemplates.excludeLabels`,
      ['internal', 'restricted'],
    ]);
  },
);

it('preserves a file-owned schedule and validates a complete editable schedule', () => {
  const locked = setup('aap', true);
  expect(
    locked.templateAdmin.read(locked.context).fields.frequency,
  ).toMatchObject({ locked: true, source: 'file' });
  expect(() =>
    locked.templateAdmin.update(locked.context, { frequency: 20 }),
  ).toThrow('editable AAP');
  const editable = setup('aap');
  expect(() =>
    editable.templateAdmin.update(editable.context, { timeout: 40 }),
  ).toThrow('timeout no greater');
});
