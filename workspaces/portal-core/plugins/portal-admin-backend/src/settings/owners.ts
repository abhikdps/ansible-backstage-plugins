import { isDeepStrictEqual } from 'node:util';
import { ConfigReader, type Config } from '@backstage/config';
import type { ConfigSourceData } from '@backstage/config-loader';
import type { AdminSettingsState } from '@ansible/portal-extension-common';
import {
  InvalidSetupSettings,
  operatorLock,
  parsePublicHttpsUrl,
  type PortalSettingsRegistration,
  type SettingsAdminBinding,
  type SettingsOwner,
  type SettingsRevision,
  type SetupProviderBinding,
  type Values,
} from '@ansible/portal-plugin-node';
import { readSetupManifests } from './setupManifests';

export const emptySettingsRegistration: PortalSettingsRegistration = {
  owners: [],
};

function isPublicSetting(
  binding: SetupProviderBinding,
  path: string,
  value: unknown,
) {
  return binding.frontendPaths?.some(declaration =>
    typeof declaration === 'string'
      ? declaration === path &&
        (typeof value === 'boolean' || typeof value === 'number')
      : declaration.path === path &&
        declaration.type === 'https-url' &&
        Boolean(parsePublicHttpsUrl(value)),
  );
}

function hasDeclaration(data: unknown, path: string) {
  let value = data;
  for (const segment of path.split('.')) {
    if (value === null) return true;
    if (typeof value !== 'object' || !value || !Object.hasOwn(value, segment))
      return false;
    value = (value as Values)[segment];
  }
  return value !== undefined;
}

function writeConfigValue(data: Values, path: string, value: unknown) {
  const segments = path.split('.');
  const key = segments.pop()!;
  let parent = data;
  for (const segment of segments) parent = (parent[segment] ??= {}) as Values;
  parent[key] = value;
}

function ownsPath(root: string, path: string) {
  return root === path || path.startsWith(`${root}.`);
}

function validPath(path: string) {
  return path
    .split('.')
    .every(
      key =>
        key && !Object.hasOwn(Object.prototype, key) && key !== 'prototype',
    );
}

const deploymentPaths = [
  'app',
  'backend',
  'auth.environment',
  'permission',
  'ansible.portal.onboarding',
  'ansible.portal.settings.cli',
  'ansible.portal.settings.rollout',
  'ansible.portal.settings.projectedRevision',
];

type RegisteredSection = SetupProviderBinding & {
  owner: SettingsOwner;
  version: number;
};
type RegisteredAdminBinding = SettingsAdminBinding & { owner: SettingsOwner };

export function settingsOwners(
  sources: ConfigSourceData[],
  environment: string,
  registration: PortalSettingsRegistration,
  localDev = false,
) {
  const operator = ConfigReader.fromConfigs(sources);
  function field(paths: string[]): AdminSettingsState['fields'][string] {
    const declarations = sources.filter(source =>
      paths.some(path => hasDeclaration(source.data, path)),
    );
    if (declarations.some(source => source.context === 'env'))
      return { source: 'environment', locked: true };
    if (declarations.length) return { source: 'file', locked: true };
    return { source: 'database', locked: false };
  }

  const owners = registration.owners.map(factory =>
    factory({ config: operator, environment, localDev, field }),
  );
  const sections = new Map<string, RegisteredSection>();
  const admin = new Map<string, RegisteredAdminBinding>();
  const headless = new Map<string, RegisteredAdminBinding>();
  const legacyKeys = new Set<string>();
  const ownerIds = new Set<string>();
  const declaredPaths: string[] = [];

  function add(
    owner: SettingsOwner,
    binding: SetupProviderBinding,
    version = binding.version ?? 1,
  ) {
    if (
      sections.has(binding.form.id) ||
      !binding.paths.length ||
      !Number.isSafeInteger(version) ||
      version < 1
    ) {
      throw new Error('Invalid or duplicate Portal setup section.');
    }
    for (const path of binding.paths) {
      if (
        !validPath(path) ||
        deploymentPaths.some(
          root => ownsPath(root, path) || ownsPath(path, root),
        ) ||
        declaredPaths.some(
          claim => ownsPath(claim, path) || ownsPath(path, claim),
        )
      ) {
        throw new Error(
          'Portal settings contributions declare overlapping or invalid configuration paths.',
        );
      }
      declaredPaths.push(path);
    }
    sections.set(binding.form.id, { ...binding, owner, version });
  }

  for (const owner of owners) {
    if (!owner) continue;
    if (ownerIds.has(owner.id))
      throw new Error('Duplicate Portal settings owner.');
    ownerIds.add(owner.id);
    for (const key of owner.legacyKeys ?? []) {
      if (
        legacyKeys.has(key) ||
        !validPath(key) ||
        key.includes('.') ||
        ['version', 'setupContributions'].includes(key)
      ) {
        throw new Error('Invalid or duplicate Portal settings revision key.');
      }
      legacyKeys.add(key);
    }
    for (const binding of owner.sections) add(owner, binding);
    for (const binding of owner.admin ?? []) {
      if (binding.headless) {
        const id = binding.settings.id;
        const section = sections.get(id);
        const {
          fields,
          secretFields = [],
          clearFields = [],
        } = binding.headless;
        if (
          !validPath(id) ||
          headless.has(id) ||
          section?.owner !== owner ||
          !Number.isSafeInteger(binding.headless.version ?? 1) ||
          (binding.headless.version ?? 1) < 1 ||
          [...fields, ...secretFields].some(
            key =>
              !validPath(key) ||
              !Object.hasOwn(binding.settings.schema.properties as object, key),
          ) ||
          fields.some(key => secretFields.includes(key)) ||
          clearFields.some(key => !fields.includes(key) || section?.storage)
        )
          throw new Error('Invalid Portal headless settings declaration.');
        headless.set(id, { ...binding, owner });
      }
      for (const operation of [
        binding.settings.getOperationId,
        binding.settings.saveOperationId,
      ]) {
        if (admin.has(operation))
          throw new Error('Duplicate Portal settings operation.');
        admin.set(operation, { ...binding, owner });
      }
    }
  }

  for (const manifest of readSetupManifests(operator).values()) {
    const deployed = operator.getOptionalConfig(manifest.path)?.get() as
      | Values
      | undefined;
    const isLocked = field([manifest.path]).locked;
    const values: Values = {};
    const locked: Record<string, string> = {};
    for (const [key, spec] of Object.entries(manifest.schema.properties)) {
      if (isLocked) locked[key] = operatorLock;
      if (
        !manifest.secretFields?.includes(key) &&
        spec.type !== 'array' &&
        deployed &&
        Object.hasOwn(deployed, key)
      ) {
        values[key] = deployed[key];
      }
    }
    const { id, title, category, schema, secretFields } = manifest;
    add(
      { id: manifest.owner, sections: [] },
      {
        form: { id, title, category, schema, secretFields, values, locked },
        paths: [manifest.path],
        project: submitted => [[manifest.path, submitted]],
      },
      manifest.version,
    );
  }

  for (const binding of sections.values()) {
    const targets = [...(binding.dependencies ?? [])];
    if (binding.form.action) targets.push(binding.form.action.provides);
    if (targets.some(id => sections.get(id)?.owner !== binding.owner)) {
      throw new Error(
        'A Portal setup action or dependency references a section outside its owner.',
      );
    }
  }

  function patches(binding: RegisteredSection, values: Values) {
    return binding.project(values).filter(([path, value]) => {
      if (
        !validPath(path) ||
        !binding.paths.some(claim => ownsPath(claim, path))
      ) {
        throw new Error(
          'Portal settings contribution wrote outside its declared configuration paths.',
        );
      }
      return value !== undefined;
    });
  }

  function project(
    document: SettingsRevision,
    onInactive?: (section: string) => void,
    frontend = false,
  ): ConfigSourceData {
    const data: ConfigSourceData['data'] = {};
    for (const binding of sections.values()) {
      if (frontend && !binding.frontendPaths?.length) continue;
      const saved = document.setupContributions?.[binding.form.id];
      const required = registration.profile?.requiredSections.includes(
        binding.form.id,
      );
      const versioned =
        saved?.version === binding.version ? saved.values : undefined;
      const stored = binding.storage
        ? binding.storage.read(document)
        : versioned;
      if (!stored) {
        if (saved && !binding.storage) onInactive?.(binding.form.id);
        continue;
      }
      const editable = binding.storage
        ? stored
        : Object.fromEntries(
            Object.entries(stored).filter(
              ([key]) => !Object.hasOwn(binding.form.locked, key),
            ),
          );
      if (!Object.keys(editable).length) continue;
      try {
        for (const [path, value] of patches(binding, editable)) {
          // Lower-priority projection preserves existing file and environment values.
          if (frontend && !isPublicSetting(binding, path, value)) continue;
          if (!field([path]).locked) writeConfigValue(data, path, value);
        }
      } catch (error) {
        if (!(error instanceof InvalidSetupSettings) || required) throw error;
        onInactive?.(binding.form.id);
      }
    }
    for (const section of Object.keys(document.setupContributions ?? {})) {
      if (!sections.has(section)) onInactive?.(section);
    }
    return { context: 'portal-settings', data };
  }

  function saveSection(
    document: SettingsRevision,
    binding: RegisteredSection,
    values: Values,
  ) {
    patches(binding, values);
    if (binding.storage) {
      const legacy = binding.storage.write(values);
      if (
        Object.keys(legacy).some(
          key => !binding.owner.legacyKeys?.includes(key),
        )
      ) {
        throw new Error(
          'Portal settings contribution wrote outside its declared revision keys.',
        );
      }
      return { ...document, ...legacy };
    }
    return {
      ...document,
      setupContributions: {
        ...document.setupContributions,
        [binding.form.id]: { version: binding.version, values },
      },
    };
  }

  const effective = (document: SettingsRevision): Config =>
    ConfigReader.fromConfigs([project(document), ...sources]);

  function updateAdmin(
    binding: RegisteredAdminBinding,
    document: SettingsRevision,
    patch: Values,
  ) {
    const updated = binding.update({ document, field, effective }, patch);
    const keys = new Set([...Object.keys(document), ...Object.keys(updated)]);
    keys.delete('setupContributions');
    for (const key of keys) {
      if (
        !isDeepStrictEqual(document[key], updated[key]) &&
        !binding.owner.legacyKeys?.includes(key)
      ) {
        throw new Error(
          'Portal settings operation wrote outside its declared revision keys.',
        );
      }
    }
    const before = document.setupContributions ?? {};
    const after = updated.setupContributions ?? {};
    for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (
        !isDeepStrictEqual(before[id], after[id]) &&
        sections.get(id)?.owner !== binding.owner
      ) {
        throw new Error(
          'Portal settings operation wrote outside its registered sections.',
        );
      }
    }
    return updated;
  }

  function clearAdmin(
    binding: RegisteredAdminBinding,
    document: SettingsRevision,
    names: readonly string[],
  ) {
    const id = binding.settings.id;
    const section = sections.get(id)!;
    const current = binding.read({ document, field, effective });
    if (
      names.some(
        name =>
          !binding.headless?.clearFields?.includes(name) ||
          current.fields[name]?.locked,
      )
    )
      throw new InvalidSetupSettings('One or more settings cannot be cleared.');
    const saved = document.setupContributions?.[id];
    if (!saved) return document;
    if (saved.version !== section.version) {
      throw new InvalidSetupSettings(
        'This setting was saved with an unsupported version.',
      );
    }
    const values = Object.fromEntries(
      Object.entries(saved.values).filter(([name]) => !names.includes(name)),
    );
    if (!Object.keys(values).length) {
      const contributions = { ...document.setupContributions };
      delete contributions[id];
      return { ...document, setupContributions: contributions };
    }
    return saveSection(document, section, values);
  }

  return {
    sections,
    admin,
    headless,
    field,
    validateProjection: patches,
    saveSection,
    updateAdmin,
    clearAdmin,
    project,
    projectFrontend: (document: SettingsRevision) =>
      project(document, undefined, true).data,
    effective,
  };
}
