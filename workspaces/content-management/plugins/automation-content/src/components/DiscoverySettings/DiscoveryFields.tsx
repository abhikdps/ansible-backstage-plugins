import { useRef, type ReactNode } from 'react';
import {
  Button,
  Flex,
  NumberField,
  Select,
  Switch,
  Text,
  TextField,
} from '@backstage/ui';
import type { SetupSettingsSchema } from '@ansible/portal-extension-common';
import styles from './discoverySettings.module.css';

type Values = Record<string, unknown>;
type Choices = readonly { value: string; label: string }[];
export type RowDetails = (
  row: Values,
  replace: (row: Values) => void,
  disabled: boolean,
) => ReactNode;

interface FieldProps {
  field: SetupSettingsSchema['properties'][string];
  value: unknown;
  disabled: boolean;
  required?: boolean;
  choiceField?: string;
  options?: Choices;
  rowDetails?: RowDetails;
  onChange(value: unknown): void;
}

function Rows({
  field,
  value,
  disabled,
  choiceField,
  options,
  rowDetails,
  onChange,
}: FieldProps & { field: Extract<FieldProps['field'], { type: 'array' }> }) {
  const rows = (value ?? []) as Values[];
  const next = useRef(rows.length);
  const keys = useRef(rows.map((_, index) => index));
  const rowLabel = field.itemLabel ?? 'Entry';
  return (
    <fieldset className={styles.list}>
      <legend>{field.title}</legend>
      <Flex direction="column" gap="3">
        {field.description && <Text>{field.description}</Text>}
        {rows.length === 0 && <Text>No entries configured.</Text>}
        {rows.map((row, index) => {
          const replace = (entry: Values) =>
            onChange(
              rows.map((item, position) => (position === index ? entry : item)),
            );
          return (
            <fieldset key={keys.current[index] ?? index} className={styles.row}>
              <legend>
                {rowLabel} {index + 1}
              </legend>
              <Flex direction="column" gap="3">
                {Object.entries(field.items.properties).map(
                  ([name, property]) => (
                    <DiscoveryField
                      key={name}
                      field={property}
                      value={row[name]}
                      disabled={disabled}
                      required={field.items.required?.includes(name)}
                      choiceField={choiceField}
                      options={name === choiceField ? options : undefined}
                      onChange={updated => {
                        const entry = { ...row };
                        if (updated === undefined) delete entry[name];
                        else entry[name] = updated;
                        replace(entry);
                      }}
                    />
                  ),
                )}
                {rowDetails?.(row, replace, disabled)}
                {!disabled && (
                  <Button
                    type="button"
                    variant="tertiary"
                    onPress={() => {
                      keys.current.splice(index, 1);
                      onChange(
                        rows.filter((_, position) => position !== index),
                      );
                    }}
                  >
                    Remove {rowLabel.toLowerCase()} {index + 1}
                  </Button>
                )}
              </Flex>
            </fieldset>
          );
        })}
        {!disabled && rows.length < (field.maxItems ?? 30) && (
          <Button
            type="button"
            variant="secondary"
            onPress={() => {
              keys.current.push(next.current++);
              onChange([...rows, {}]);
            }}
          >
            {field.addLabel ?? 'Add entry'}
          </Button>
        )}
      </Flex>
    </fieldset>
  );
}

export function DiscoveryField({
  field,
  value,
  disabled,
  required,
  options,
  choiceField,
  rowDetails,
  onChange,
}: FieldProps) {
  if (field.type === 'array') {
    return (
      <Rows
        {...{
          field,
          value,
          disabled,
          choiceField,
          options,
          rowDetails,
          onChange,
        }}
      />
    );
  }

  if (field.type === 'boolean') {
    return (
      <Switch
        label={field.title}
        isDisabled={disabled}
        isSelected={value === true}
        onChange={onChange}
      />
    );
  }

  if (field.type === 'integer') {
    return (
      <NumberField
        label={field.title}
        description={field.description}
        isDisabled={disabled}
        isRequired={required}
        minValue={field.minimum}
        maxValue={field.maximum}
        value={typeof value === 'number' ? value : NaN}
        onChange={next => onChange(Number.isFinite(next) ? next : undefined)}
      />
    );
  }

  if (options) {
    const selected = typeof value === 'string' ? value : null;
    const current = options.find(option => option.value === selected);
    if (disabled)
      return (
        <Text>
          {field.title}
          {': '}
          {current?.label ?? selected ?? 'None selected'}
        </Text>
      );
    return (
      <Select
        label={field.title}
        description={
          selected && !current
            ? `Previously selected: ${selected}. Choose an approved option or remove this entry.`
            : field.description
        }
        isRequired={required}
        options={options.map(({ value: id, label }) => ({ id, label }))}
        selectedKey={current?.value ?? null}
        onSelectionChange={next => onChange(next ?? undefined)}
      />
    );
  }

  return (
    <TextField
      label={field.title}
      description={field.description}
      value={typeof value === 'string' ? value : ''}
      isDisabled={disabled}
      isRequired={required}
      maxLength={field.maxLength}
      minLength={field.minLength}
      onChange={onChange}
    />
  );
}
