import { Button, Text } from '@backstage/ui';
import { pahSetupSettings } from '@ansible/automation-content-common/adminSettings';
import type { AdminSettingsEditorProps } from '@ansible/portal-extension-api/alpha';
import type { RowDetails } from './DiscoverySettings/DiscoveryFields';
import { DiscoverySettingsEditor } from './DiscoverySettings/DiscoverySettingsEditor';

const repositorySchedule: RowDetails = (row, replace, disabled) => {
  if (row.deploymentSchedule)
    return <Text>Uses a deployment-managed repository schedule.</Text>;
  if (row.frequency === undefined && row.timeout === undefined)
    return <Text>Inherits the default repository schedule.</Text>;
  if (disabled) return <Text>Uses a repository-specific schedule.</Text>;
  return (
    <Button
      type="button"
      variant="secondary"
      onPress={() => replace({ name: row.name })}
    >
      Use default schedule
    </Button>
  );
};

export function PahSettingsEditor({ state, save }: AdminSettingsEditorProps) {
  const repositories = (state.values.repositorySettings ?? []) as {
    name: string;
  }[];
  return (
    <DiscoverySettingsEditor
      key={state.revision}
      state={{ ...state, values: { ...state.values, repositories } }}
      save={save}
      schema={pahSetupSettings.schema}
      rowDetails={repositorySchedule}
      warning={patch => {
        const edited = patch.repositories as typeof repositories | undefined;
        const removed =
          edited &&
          repositories.some(
            previous =>
              !edited.some(repository => repository.name === previous.name),
          );
        if (patch.enabled === false || removed)
          return state.live
            ? 'Removed sources stop syncing when the change applies. Portal cleans up their catalog contributions.'
            : 'After restart, retired sources stop syncing and their catalog entries follow the deployment’s orphan policy.';
        return undefined;
      }}
    />
  );
}
