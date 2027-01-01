import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import type { MouseEvent } from 'react';
import {
  configApiRef,
  discoveryApiRef,
  fetchApiRef,
  useApi,
} from '@backstage/core-plugin-api';
import {
  Accordion,
  AccordionPanel,
  AccordionTrigger,
  Alert,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Container,
  Flex,
  Link,
  SearchField,
  Skeleton,
  Text,
} from '@backstage/ui';
import { useLinkClickHandler, useSearchParams } from 'react-router-dom';
import {
  portalContributionsApiRef,
  type AdminSettingsApply,
  type AdminSettingsDescriptor,
  type AdminSettingsEditorProps,
  type AdminSettingsRestart,
  type AdminSettingsSaved,
  type AdminSettingsState,
} from '@ansible/portal-extension-api/alpha';
import { SettingsShell, type SettingsShellProps } from '../SettingsShell';
import { ErrorBoundary } from '../ErrorBoundary';
import { RestartConfirmationDialog } from './RestartConfirmationDialog';
import { usePageAccess } from './usePageAccess';
import styles from './AdminSettingsPage.module.css';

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

type SettingsEdit = {
  expectedRevision: string;
  patch: Record<string, unknown>;
};

function SettingsLoading() {
  return (
    <div role="progressbar" aria-label="Loading configuration">
      <Skeleton width="100%" height={40} />
    </div>
  );
}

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
      return Object.keys(patch).length ? save(patch) : false;
    },
    [save, state],
  );
  const uiSchema = { ...descriptor.settings.uiSchema };
  const schema = descriptor.settings.schema as SettingsShellProps<
    Record<string, unknown>
  >['schema'];
  const properties = { ...schema.properties };
  for (const [name, field] of Object.entries(state.fields)) {
    const property = properties[name];
    const hasChoices =
      property &&
      typeof property === 'object' &&
      property.type === 'string' &&
      field.options?.length &&
      !field.locked;
    if (hasChoices) {
      properties[name] = {
        ...property,
        oneOf: field.options?.map(option => ({
          const: option.value,
          title: option.label,
        })),
      };
    }
    uiSchema[name] = {
      ...(uiSchema[name] as object | undefined),
      ...(hasChoices && { 'ui:widget': 'StringChoice' }),
      'ui:disabled': field.locked,
      ...(field.reason && { 'ui:help': field.reason }),
      ...(field.secretPresent && {
        'ui:help': 'Credential configured. Leave blank to keep it.',
      }),
    };
  }
  return (
    <SettingsShell
      idPrefix={descriptor.settings.id}
      schema={{ ...schema, properties }}
      uiSchema={uiSchema}
      onLoad={load}
      onSave={savePatch}
      readOnly={!state.canEdit}
    />
  );
}

const livePresentation = {
  saved: { status: 'info', title: 'Saved. Waiting to apply.' },
  applying: { status: 'info', title: 'Applying settings.' },
  active: { status: 'success', title: 'Settings are active.' },
  failed: {
    status: 'danger',
    title: 'Settings could not be applied. Retrying.',
  },
} as const;

const syncLabels = {
  pending: 'Queued',
  syncing: 'Syncing',
  success: 'Synced',
  failure: 'Failed',
} as const;

const sourceLabels = {
  file: 'Deployment file',
  environment: 'Environment variable',
  database: 'Portal settings',
  default: 'Default',
} as const;

function LiveStatus({
  live,
}: {
  live: NonNullable<AdminSettingsState['live']>;
}) {
  const failedSources = live.sync?.filter(
    source => source.outcome === 'failure',
  ).length;
  return (
    <>
      <div role="status">
        <Alert {...livePresentation[live.state]} />
      </div>
      {!!live.sync?.length && (
        <Accordion>
          <AccordionTrigger
            title="Source sync status"
            subtitle={failedSources ? `${failedSources} failed` : undefined}
          />
          <AccordionPanel>
            <ul className={styles.detailsList} aria-label="Source sync status">
              {live.sync.map(source => (
                <li className={styles.detailRow} key={source.id}>
                  <Text variant="body-small">{source.id}</Text>
                  <Badge
                    size="small"
                    data-outcome={source.outcome}
                    className={styles.syncBadge}
                  >
                    {syncLabels[source.outcome]}
                  </Badge>
                </li>
              ))}
            </ul>
          </AccordionPanel>
        </Accordion>
      )}
    </>
  );
}

function ConfigurationSources({
  fields,
  properties,
}: {
  fields: AdminSettingsState['fields'];
  properties: AdminSettingsDescriptor['settings']['schema']['properties'];
}) {
  const schema = properties as Record<string, { title?: string }> | undefined;
  return (
    <Accordion>
      <AccordionTrigger title="Configuration sources" />
      <AccordionPanel>
        <dl className={styles.detailsList}>
          {Object.entries(fields).map(([name, field]) => (
            <div className={styles.detailRow} key={name}>
              <dt>
                <Text as="span" variant="body-small">
                  {schema?.[name]?.title ?? name}
                </Text>
              </dt>
              <dd className={styles.sourceValue}>
                <Text variant="body-small" color="secondary">
                  {sourceLabels[field.source]}
                </Text>
                {field.locked && <Badge size="small">Read-only</Badge>}
              </dd>
            </div>
          ))}
        </dl>
      </AccordionPanel>
    </Accordion>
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
  const [confirmation, setConfirmation] = useState<{
    edit: SettingsEdit;
    requiresSignIn?: boolean;
  }>();
  const [restartRequested, setRestartRequested] = useState<{
    revision: string;
    requiresSignIn?: boolean;
  }>();
  const [restartOutcome, setRestartOutcome] = useState<
    'applied' | 'rolled-back' | 'failed'
  >();
  const Editor = useMemo(
    () =>
      loadEditor &&
      lazy(async () => ({
        default: await loadEditor(),
      })),
    [loadEditor],
  );

  const call = useCallback(
    async <T,>(
      operation: string,
      body?: object,
      preview = false,
    ): Promise<T> => {
      const base = await discovery.getBaseUrl('portal-admin');
      const result = await fetchApi.fetch(
        `${base}/settings/${encodeURIComponent(operation)}${preview ? '/preview' : ''}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        },
      );
      if (!result.ok) {
        const data = await result.json().catch(() => undefined);
        throw new Error(
          data?.message ??
            (result.status === 409
              ? 'Settings changed. Reload the section before saving.'
              : `Settings request failed (HTTP ${result.status}).`),
        );
      }
      return result.json();
    },
    [discovery, fetchApi],
  );

  const load = useCallback(async () => {
    setError(false);
    try {
      const settingsState = await call<AdminSettingsState>(
        settings.getOperationId,
      );
      setState(settingsState);
      const restart = settingsState.restart;
      if (
        restart &&
        ['queued', 'starting', 'restoring'].includes(restart.state)
      ) {
        setRestartRequested(
          current => current ?? { revision: restart.revision },
        );
      }
    } catch {
      setError(true);
    }
  }, [call, settings.getOperationId]);
  useEffect(() => {
    void load();
  }, [load]);

  const liveRevision = state?.live?.desiredVersion;
  useEffect(() => {
    if (!liveRevision) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const status = await call<AdminSettingsState>(settings.getOperationId);
        if (!stopped && status.revision === liveRevision) {
          setState(current =>
            current?.revision === liveRevision
              ? { ...current, live: status.live }
              : current,
          );
        }
      } catch {
        // Keep the editor open if a live status request briefly fails.
      }
      if (!stopped) timer = setTimeout(poll, 2000);
    }
    timer = setTimeout(poll, 2000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [call, liveRevision, settings.getOperationId]);

  useEffect(() => {
    if (!restartRequested) return undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + 400_000;
    async function checkRestart() {
      try {
        const base = await discovery.getBaseUrl('portal-admin');
        const response = await fetch(`${base}/setup/status`, {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(2500),
          ]),
        });
        const status = response.ok
          ? ((await response.json()) as {
              state: string;
              restart?: AdminSettingsRestart;
            })
          : undefined;
        if (controller.signal.aborted) return;
        const restart = status?.restart;
        if (
          status?.state === 'running' &&
          restart?.revision === restartRequested?.revision
        ) {
          if (
            restart?.state === 'applied' ||
            restart?.state === 'rolled-back' ||
            restart?.state === 'failed'
          ) {
            if (
              restart.state === 'applied' &&
              restartRequested?.requiresSignIn
            ) {
              window.location.reload();
              return;
            }
            setRestartOutcome(restart.state);
            setRestartRequested(undefined);
            void load();
            return;
          }
        }
      } catch {
        // The Portal backend goes offline briefly during a restart.
      }
      if (controller.signal.aborted) return;
      if (Date.now() >= deadline) {
        setRestartOutcome('failed');
        setRestartRequested(undefined);
        return;
      }
      timer = setTimeout(() => void checkRestart(), 1000);
    }
    timer = setTimeout(() => void checkRestart(), 1000);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [discovery, load, restartRequested]);

  const outcome = restartOutcome ?? state?.restart?.state;

  async function save(patch: Record<string, unknown>): Promise<void | false> {
    if (!state?.canEdit || confirmation || restartRequested) return false;
    setRestartOutcome(undefined);
    const edit = { expectedRevision: state.revision, patch };
    if (state.supportsApplyPreview) {
      const apply = await call<AdminSettingsApply>(
        settings.saveOperationId,
        edit,
        true,
      );
      switch (apply.mode) {
        case 'none':
          return false;
        case 'automatic-restart':
          setConfirmation({ edit, requiresSignIn: apply.requiresSignIn });
          return false;
        case 'live':
        case 'manual-restart':
          break;
        default:
          throw new Error('Unable to determine how these settings will apply.');
      }
    }
    const saved = await call<AdminSettingsSaved>(
      settings.saveOperationId,
      edit,
    );
    setState(current => current && { ...current, ...saved });
    await load();
    return undefined;
  }

  return (
    <section aria-label={settings.title} className={styles.editor}>
      <Card>
        <CardHeader>
          <div className={styles.editorHeader}>
            <Flex direction="column" gap="1">
              <Text color="secondary" variant="body-small">
                {settings.category}
              </Text>
              <div className={styles.sectionHeading}>
                <Text as="h2" variant="title-medium">
                  {settings.title}
                </Text>
                {state && !state.canEdit && (
                  <Badge size="small">Read-only</Badge>
                )}
              </div>
            </Flex>
            {state && !error && (
              <Button
                variant="tertiary"
                size="small"
                onPress={load}
                isDisabled={Boolean(restartRequested)}
              >
                Reload section
              </Button>
            )}
          </div>
        </CardHeader>
        <CardBody>
          <Flex direction="column" gap="4">
            {error && (
              <Alert
                status="danger"
                title="Settings are unavailable"
                customActions={
                  <Button variant="secondary" onPress={load}>
                    Reload section
                  </Button>
                }
              />
            )}
            {!error && !state && <SettingsLoading />}
            {!error && state && (
              <>
                {state.live && <LiveStatus live={state.live} />}
                {!restartRequested && outcome === 'applied' && (
                  <Alert
                    status="success"
                    title="The Portal restarted and the saved settings are active."
                  />
                )}
                {!restartRequested && outcome === 'rolled-back' && (
                  <Alert
                    status="warning"
                    title="The restart failed. The Portal restored the previous settings."
                  />
                )}
                {!restartRequested && outcome === 'failed' && (
                  <Alert
                    status="danger"
                    title="The restart could not be verified. Check the Portal terminal before retrying."
                  />
                )}
                {restartRequested && (
                  <div role="status">
                    <Alert
                      status="info"
                      title="Settings saved. The Portal will restart."
                    />
                  </div>
                )}
                {state.pendingRestart && !restartRequested && (
                  <div role="status">
                    <Alert
                      status="warning"
                      title="Saved settings take effect after restart."
                    />
                  </div>
                )}
                <fieldset
                  disabled={!state.canEdit || Boolean(restartRequested)}
                  className={styles.editorFields}
                >
                  <Suspense fallback={<SettingsLoading />}>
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
                {Object.keys(state.fields).length > 0 && (
                  <ConfigurationSources
                    fields={state.fields}
                    properties={settings.schema.properties}
                  />
                )}
              </>
            )}
            {confirmation && (
              <RestartConfirmationDialog
                requiresSignIn={confirmation.requiresSignIn}
                onCancel={() => setConfirmation(undefined)}
                onConfirm={async () => {
                  const saved = await call<AdminSettingsSaved>(
                    settings.saveOperationId,
                    {
                      ...confirmation.edit,
                      restartConfirmed: true,
                    },
                  );
                  setState(current => current && { ...current, ...saved });
                  setRestartRequested({
                    revision: saved.revision,
                    requiresSignIn: confirmation.requiresSignIn,
                  });
                  setConfirmation(undefined);
                }}
              />
            )}
          </Flex>
        </CardBody>
      </Card>
    </section>
  );
}

function SectionLink({
  search,
  selected,
  title,
}: {
  search: string;
  selected: boolean;
  title: string;
}) {
  const navigate = useLinkClickHandler(search);
  return (
    <Link
      href={search}
      className={styles.sectionLink}
      onClick={event => navigate(event as MouseEvent<HTMLAnchorElement>)}
      aria-current={selected ? 'page' : undefined}
      weight={selected ? 'bold' : undefined}
    >
      {title}
    </Link>
  );
}

function SettingsSections({
  sections,
}: {
  sections: AdminSettingsDescriptor[];
}) {
  const [searchParams] = useSearchParams();
  const requestedSection = searchParams.get('section');
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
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

  const visibleGroups = ordered.flatMap(([category, group]) => {
    const matches = group.filter(({ settings }) =>
      `${category} ${settings.title}`.toLowerCase().includes(query),
    );
    return matches.length ? [{ category, matches }] : [];
  });

  return (
    <div className={sections.length > 0 ? styles.layout : undefined}>
      {sections.length > 0 && (
        <nav aria-label="Configuration sections" className={styles.navigation}>
          <Card>
            <CardHeader>
              <SearchField
                aria-label="Find a section"
                placeholder="Find a section"
                size="small"
                value={search}
                onChange={setSearch}
              />
            </CardHeader>
            <CardBody className={styles.navigationBody}>
              <Flex direction="column" gap="4">
                {visibleGroups.map(({ category, matches }) => (
                  <Flex key={category} direction="column" gap="1">
                    <Text
                      as="h2"
                      className={styles.category}
                      variant="body-small"
                      weight="bold"
                      color="secondary"
                    >
                      {category}
                    </Text>
                    <ul className={styles.sectionList}>
                      {matches.map(({ settings }) => {
                        const params = new URLSearchParams(searchParams);
                        params.set('section', settings.id);
                        return (
                          <li key={settings.id}>
                            <SectionLink
                              search={`?${params.toString()}`}
                              selected={selected?.settings.id === settings.id}
                              title={settings.title}
                            />
                          </li>
                        );
                      })}
                    </ul>
                  </Flex>
                ))}
                {visibleGroups.length === 0 && (
                  <Text role="status" variant="body-small" color="secondary">
                    No matching sections
                  </Text>
                )}
              </Flex>
            </CardBody>
          </Card>
        </nav>
      )}
      <div className={styles.editor}>
        {selected ? (
          <ErrorBoundary
            key={selected.settings.id}
            contributionId={selected.settings.id}
          >
            <SettingsSection descriptor={selected} />
          </ErrorBoundary>
        ) : (
          <Alert
            status="warning"
            title={
              requestedSection === null
                ? 'No configuration sections are enabled'
                : 'This configuration section is unavailable'
            }
          />
        )}
      </div>
    </div>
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
      (config.getOptionalBoolean(section.enabledByConfig) ??
        section.enabledByDefault ??
        false),
  );
  const enabled = config.getOptionalBoolean('ansible.portal.settings.enabled');
  return (
    <Container py="6" className={styles.page}>
      <Flex direction="column" gap="6">
        <Text as="h1" variant="title-large" className={styles.title}>
          Portal configuration
        </Text>
        {loading && enabled && <SettingsLoading />}
        {(!enabled || (!loading && !allowed)) && (
          <Alert status="warning" title="Portal configuration unavailable" />
        )}
        {enabled && !loading && allowed && (
          <SettingsSections sections={sections} />
        )}
      </Flex>
    </Container>
  );
}
