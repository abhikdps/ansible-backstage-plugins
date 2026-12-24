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
import { usePermission } from '@backstage/plugin-permission-react';
import {
  Content,
  Header,
  Page,
  Progress,
  WarningPanel,
} from '@backstage/core-components';
import {
  portalContributionsApiRef,
  portalSettingsReadPermission,
  type AdminSettingsDescriptor,
  type AdminSettingsEditorProps,
  type AdminSettingsSaved,
  type AdminSettingsState,
} from '@ansible/portal-extension-api/alpha';
import { SettingsShell, type SettingsShellProps } from '../SettingsShell';
import { ErrorBoundary } from '../ErrorBoundary';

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
          <Suspense fallback={<Progress />}>
            {Editor ? (
              <Editor state={state} save={save} />
            ) : (
              <SchemaEditor descriptor={descriptor} state={state} save={save} />
            )}
          </Suspense>
        </>
      )}
    </section>
  );
}

export function AdminSettingsPage() {
  const config = useApi(configApiRef);
  const { adminSettings = [] } = useApi(portalContributionsApiRef);
  const { allowed, loading } = usePermission({
    permission: portalSettingsReadPermission,
  });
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
        {enabled &&
          allowed &&
          sections.map(section => (
            <ErrorBoundary
              key={section.settings.id}
              contributionId={section.settings.id}
            >
              <SettingsSection descriptor={section} />
            </ErrorBoundary>
          ))}
      </Content>
    </Page>
  );
}
