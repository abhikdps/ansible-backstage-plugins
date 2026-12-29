// eslint-disable-next-line @backstage/no-undeclared-imports -- Bundled into the standalone browser asset at build time.
import { useRef } from 'react';
import {
  Button,
  Flex,
  NumberField,
  Select,
  Switch,
  TextField,
} from '@backstage/ui';
import type {
  SetupSettingField,
  SetupSettingsForm,
} from '@ansible/portal-extension-common';

type Values = Record<string, unknown>;

interface FieldsProps {
  form: SetupSettingsForm;
  values: Values;
  onChange: (field: string, value: unknown) => void;
}

function RepeatedFields({
  title,
  schema,
  rows,
  onChange,
  locked,
  limit,
  addLabel,
  itemLabel,
  description,
}: {
  title: string;
  schema: SetupSettingsForm['schema'];
  rows: Values[];
  onChange: (rows: Values[]) => void;
  locked?: string;
  limit?: number;
  addLabel?: string;
  itemLabel?: string;
  description?: string;
}) {
  const next = useRef(rows.length);
  const keys = useRef(rows.map((_, index) => index));
  return (
    <fieldset className="setup-list">
      <legend>{title}</legend>
      <Flex direction="column" gap="3">
        {description && <p className="setup-note">{description}</p>}
        {locked && <p className="setup-note">{locked}</p>}
        {rows.map((row, index) => (
          <fieldset
            key={keys.current[index] ?? index}
            disabled={Boolean(locked)}
          >
            <legend>
              {itemLabel ?? 'Entry'} {index + 1}
            </legend>
            <Fields
              form={{
                id: '',
                title,
                category: '',
                schema,
                locked: {},
                values: {},
              }}
              values={row}
              onChange={(field, value) =>
                onChange(
                  rows.map((entry, position) =>
                    position === index ? { ...entry, [field]: value } : entry,
                  ),
                )
              }
            />
            {!locked && (
              <Button
                variant="tertiary"
                onPress={() => {
                  keys.current.splice(index, 1);
                  onChange(rows.filter((_, position) => position !== index));
                }}
              >
                Remove {itemLabel?.toLowerCase() ?? 'entry'} {index + 1}
              </Button>
            )}
          </fieldset>
        ))}
        {!locked && rows.length < (limit ?? 30) && (
          <Button
            variant="secondary"
            onPress={() => {
              keys.current.push(next.current++);
              onChange([...rows, {}]);
            }}
          >
            {addLabel ?? 'Add entry'}
          </Button>
        )}
      </Flex>
    </fieldset>
  );
}

export function Fields({ form, values, onChange }: FieldsProps) {
  return (
    <Flex direction="column" gap="4">
      {Object.entries(form.schema.properties).map(([name, field]) => {
        const value = Object.hasOwn(values, name)
          ? values[name]
          : form.values[name];
        const locked = form.locked[name];
        const required = form.schema.required?.includes(name);
        const secret = form.secretFields?.includes(name);
        if (field.type === 'array') {
          return (
            <RepeatedFields
              key={name}
              title={field.title}
              schema={field.items}
              rows={Array.isArray(value) ? value : []}
              locked={locked}
              limit={field.maxItems}
              addLabel={field.addLabel}
              itemLabel={field.itemLabel}
              description={field.description}
              onChange={rows => onChange(name, rows)}
            />
          );
        }
        if (locked) {
          let display = locked;
          if (!secret && typeof value === 'boolean') {
            display = `${value ? 'On' : 'Off'} · ${locked}`;
          } else if (
            !secret &&
            (typeof value === 'string' || typeof value === 'number')
          ) {
            const label = field.options?.find(
              option => option.value === value,
            )?.label;
            display = `${label ?? value} · ${locked}`;
          }
          return (
            <div key={name}>
              <strong>{field.title}</strong>
              <div>{display}</div>
            </div>
          );
        }
        if (field.type === 'boolean') {
          return (
            <Switch
              key={name}
              label={field.title}
              isSelected={value === true}
              onChange={next => onChange(name, next)}
            />
          );
        }
        if (field.type === 'integer') {
          return (
            <NumberField
              key={name}
              label={field.title}
              description={field.description}
              minValue={field.minimum}
              maxValue={field.maximum}
              isRequired={required}
              value={typeof value === 'number' ? value : NaN}
              onChange={next =>
                onChange(name, Number.isFinite(next) ? next : undefined)
              }
            />
          );
        }
        if (secret) {
          return (
            <SecretField
              key={name}
              label={field.title}
              required={required}
              value={typeof value === 'string' ? value : ''}
              onChange={next => onChange(name, next)}
            />
          );
        }
        if (field.options) {
          return (
            <Select
              key={name}
              label={field.title}
              description={field.description}
              options={field.options.map(({ value: id, label }) => ({
                id,
                label,
              }))}
              isRequired={required}
              selectedKey={typeof value === 'string' ? value : null}
              onSelectionChange={next => onChange(name, next ?? undefined)}
            />
          );
        }
        return (
          <TextField
            key={name}
            label={field.title}
            description={field.description}
            type={field.format === 'uri' ? 'url' : 'text'}
            isRequired={required}
            value={typeof value === 'string' ? value : ''}
            onChange={next => onChange(name, next)}
          />
        );
      })}
    </Flex>
  );
}

function reviewValue(field: SetupSettingField, value: unknown): string {
  if (field.type === 'array' && Array.isArray(value)) {
    return value.length
      ? value
          .map((row: Values) =>
            Object.entries(field.items.properties)
              .filter(([key]) => row[key] !== undefined)
              .map(
                ([key, item]) =>
                  `${item.title}: ${reviewValue(item, row[key])}`,
              )
              .join(', '),
          )
          .join(' · ')
      : 'None';
  }
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  if (field.type !== 'array') {
    const option = field.options?.find(choice => choice.value === value);
    if (option) return option.label;
  }
  return String(value);
}

export function ReviewFields({
  form,
  values,
  showTitle = true,
}: Omit<FieldsProps, 'onChange'> & { showTitle?: boolean }) {
  return (
    <section>
      {showTitle && <h3>{form.title}</h3>}
      <dl className="setup-review">
        {Object.entries(form.schema.properties).flatMap(([name, field]) => {
          const value = values[name] ?? form.values[name];
          if (value === undefined) return [];
          return [
            <dt key={`${name}-label`}>{field.title}</dt>,
            <dd key={name}>
              {form.secretFields?.includes(name)
                ? 'Provided'
                : reviewValue(field, value)}
              {form.locked[name] && ` · ${form.locked[name]}`}
            </dd>,
          ];
        })}
      </dl>
    </section>
  );
}

export function SecretField({
  label,
  value,
  required,
  onChange,
}: {
  label: string;
  value: string;
  required?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label className="setup-secret">
      {label}
      <input
        type="password"
        autoComplete="off"
        required={required}
        value={value}
        onChange={event => onChange(event.target.value)}
      />
    </label>
  );
}
