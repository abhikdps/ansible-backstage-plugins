import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  configApiRef,
  discoveryApiRef,
  fetchApiRef,
  useApi,
} from '@backstage/core-plugin-api';
import Box from '@material-ui/core/Box';
import MuiLink from '@material-ui/core/Link';
import List from '@material-ui/core/List';
import ListItem from '@material-ui/core/ListItem';
import ListSubheader from '@material-ui/core/ListSubheader';
import { Link as RouterLink, useSearchParams } from 'react-router-dom';
import {
  Content,
  Header,
  Page,
  Progress,
  WarningPanel,
} from '@backstage/core-components';
import {
  portalContributionsApiRef,
  type AdminSettingsDescriptor,
  type AdminSettingsEditorProps,
  type AdminSettingsSaved,
  type AdminSettingsState,
} from '@ansible/portal-extension-api/alpha';
import { SettingsShell, type SettingsShellProps } from '../SettingsShell';
import { ErrorBoundary } from '../ErrorBoundary';
import { usePageAccess } from './usePageAccess';

const settingsPageId = 'page:portal/admin-settings';
const categoryOrder = new Map(
  [
    'Connections',
    'Sync Settings',
    'EE Builder',
    'SCM Integration',
    'Advanced',
  ].map((category, index) => [category, index]),
);

function SchemaEditor({
  descriptor,
  state,
  save,
}: AdminSettingsEditorProps & { descriptor: AdminSettingsDescriptor }) {
  const load = useCallback(async () => state.values, [state.values]);
  const savePatch = useCallback(
    async (values: Record<string, unknown>) => {
      const patch = Object.fromEntries(
        Object.entries(values).filter(
          ([field, value]) =>
            !state.fields[field]?.locked &&
            value !== state.values[field] &&
            !(state.fields[field]?.secretPresent && !value),
        ),
      );
      if (Object.keys(patch).length) await save(patch);
    },
    [save, state],
  );
  const uiSchema = { ...descriptor.settings.uiSchema };
  for (const [name, field] of Object.entries(state.fields)) {
    uiSchema[name] = {
      ...(uiSchema[name] as object | undefined),
      'ui:disabled': field.locked,
      'ui:help': field.secretPresent
        ? 'Credential configured. Leave blank to keep it.'
        : undefined,
    };
  }
  return (
    <SettingsShell
      idPrefix={descriptor.settings.id}
      schema={
        descriptor.settings.schema as SettingsShellProps<
          Record<string, unknown>
        >['schema']
      }
      uiSchema={uiSchema}
      onLoad={load}
      onSave={savePatch}
      readOnly={!state.canEdit}
    />
  );
}

function SettingsSection({
  descriptor,
}: {
  descriptor: AdminSettingsDescriptor;
}) {
  const { settings, loadEditor } = descriptor;
  const discovery = useApi(discoveryApiRef);
  const fetchApi = useApi(fetchApiRef);
  const [state, setState] = useState<AdminSettingsState>();
  const [error, setError] = useState(false);
  const Editor = useMemo(
    () =>
      loadEditor &&
      lazy(async () => ({
        default: await loadEditor(),
      })),
    [loadEditor],
  );

  const call = useCallback(
    async <T,>(operation: string, body?: object): Promise<T> => {
      const base = await discovery.getBaseUrl('portal-admin');
      const result = await fetchApi.fetch(
        `${base}/settings/${encodeURIComponent(operation)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        },
      );
      if (!result.ok) {
        if (result.status === 409)
          throw new Error(
            'Settings changed. Reload the section before saving.',
          );
        const data = await result.json().catch(() => undefined);
        throw new Error(
          data?.message ?? `Settings request failed (HTTP ${result.status}).`,
        );
      }
      return result.json();
    },
    [discovery, fetchApi],
  );

  const load = useCallback(async () => {
    setError(false);
    try {
      setState(await call<AdminSettingsState>(settings.getOperationId));
    } catch {
      setError(true);
    }
  }, [call, settings.getOperationId]);
  useEffect(() => {
    void load();
  }, [load]);

  async function save(patch: Record<string, unknown>) {
    if (!state) return;
    const saved = await call<AdminSettingsSaved>(settings.saveOperationId, {
      expectedRevision: state.revision,
      patch,
    });
    setState({ ...state, ...saved });
    await load();
  }

  return (
    <section aria-label={settings.title}>
      <h2>{settings.title}</h2>
      {error && (
        <p role="alert">
          Settings are unavailable.{' '}
          <button type="button" onClick={load}>
            Reload section
          </button>
        </p>
      )}
      {!error && !state && <Progress />}
      {!error && state && (
        <>
          {state.pendingRestart && (
            <p role="status">Saved settings take effect after restart.</p>
          )}
          <button type="button" onClick={load}>
            Reload section
          </button>
          <ul aria-label="Configuration sources">
            {Object.entries(state.fields).map(([name, field]) => (
              <li key={name}>
                {(
                  settings.schema.properties as
                    | Record<string, { title?: string }>
                    | undefined
                )?.[name]?.title ?? name}
                : {field.source}
                {field.locked ? ' (read-only)' : ''}
              </li>
            ))}
          </ul>
          <fieldset
            disabled={!state.canEdit}
            style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
          >
            <Suspense fallback={<Progress />}>
              {Editor ? (
                <Editor state={state} save={save} />
              ) : (
                <SchemaEditor
                  descriptor={descriptor}
                  state={state}
                  save={save}
                />
              )}
            </Suspense>
          </fieldset>
        </>
      )}
    </section>
  );
}

function SettingsSections({
  sections,
}: {
  sections: AdminSettingsDescriptor[];
}) {
  const [searchParams] = useSearchParams();
  const requestedSection = searchParams.get('section');
  const categories = new Map<string, AdminSettingsDescriptor[]>();
  for (const section of sections) {
    const category = section.settings.category;
    const group = categories.get(category) ?? [];
    group.push(section);
    categories.set(category, group);
  }
  const ordered = [...categories].sort(
    ([a], [b]) =>
      (categoryOrder.get(a) ?? categoryOrder.size) -
        (categoryOrder.get(b) ?? categoryOrder.size) || a.localeCompare(b),
  );
  const selected =
    requestedSection === null
      ? ordered[0]?.[1][0]
      : sections.find(section => section.settings.id === requestedSection);

  return (
    <Box display="flex" flexWrap="wrap" style={{ gap: 24 }}>
      {sections.length > 0 && (
        <Box component="nav" aria-label="Configuration sections">
          {ordered.map(([category, group]) => (
            <List
              key={category}
              dense
              subheader={
                <ListSubheader disableSticky>{category}</ListSubheader>
              }
            >
              {group.map(({ settings }) => {
                const isSelected = selected?.settings.id === settings.id;
                const params = new URLSearchParams(searchParams);
                params.set('section', settings.id);
                return (
                  <ListItem key={settings.id} selected={isSelected}>
                    <MuiLink
                      component={RouterLink}
                      to={{ search: params.toString() }}
                      aria-current={isSelected ? 'page' : undefined}
                    >
                      {settings.title}
                    </MuiLink>
                  </ListItem>
                );
              })}
            </List>
          ))}
        </Box>
      )}
      <Box flex="1" minWidth={0}>
        {selected ? (
          <ErrorBoundary
            key={selected.settings.id}
            contributionId={selected.settings.id}
          >
            <SettingsSection descriptor={selected} />
          </ErrorBoundary>
        ) : (
          <WarningPanel
            title={
              requestedSection === null
                ? 'No configuration sections are enabled'
                : 'This configuration section is unavailable'
            }
          />
        )}
      </Box>
    </Box>
  );
}

export function AdminSettingsPage() {
  const config = useApi(configApiRef);
  const { adminSettings = [], pageAccess = [] } = useApi(
    portalContributionsApiRef,
  );
  const access = usePageAccess([settingsPageId], { recheckOnFocus: false });
  const hasRule = pageAccess.some(rule => rule.page === settingsPageId);
  const allowed = hasRule && access.allowed.has(settingsPageId);
  const loading = hasRule && access.loading;
  const sections = adminSettings.filter(
    section =>
      !section.enabledByConfig ||
      config.getOptionalBoolean(section.enabledByConfig),
  );
  const enabled = config.getOptionalBoolean('ansible.portal.settings.enabled');
  return (
    <Page themeId="tool">
      <Header title="Portal configuration" />
      <Content>
        {loading && enabled && <Progress />}
        {(!enabled || (!loading && !allowed)) && (
          <WarningPanel title="Portal configuration unavailable" />
        )}
        {enabled && !loading && allowed && (
          <SettingsSections sections={sections} />
        )}
      </Content>
    </Page>
  );
}
