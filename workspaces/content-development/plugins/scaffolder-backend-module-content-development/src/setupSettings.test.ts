import { ConfigReader } from '@backstage/config';
import { contentDevelopmentSettingsOwner } from './setupSettings';

const path = 'ansible.ee.usePopupOAuth';

function context(enabled: boolean, locked = false) {
  return {
    config: new ConfigReader({
      ansible: { 'content-development': { enabled } },
    }),
    environment: 'development',
    localDev: true,
    field: () => ({
      source: locked ? ('file' as const) : ('database' as const),
      locked,
    }),
  };
}

it('contributes the existing publishing config as a frontend-safe setting', () => {
  const [binding] = contentDevelopmentSettingsOwner(context(true))!.sections;
  expect(binding.form.schema.properties.usePopupOAuth.type).toBe('boolean');
  expect(binding.form.locked).toEqual({});
  expect(binding.frontendPaths).toEqual([path]);
  expect(binding.project({ usePopupOAuth: true })).toEqual([[path, true]]);
});

it('omits the section when disabled and respects deployment-owned config', () => {
  expect(contentDevelopmentSettingsOwner(context(false))).toBeUndefined();
  const [binding] = contentDevelopmentSettingsOwner(
    context(true, true),
  )!.sections;
  expect(binding.form.locked).toHaveProperty('usePopupOAuth');
});
