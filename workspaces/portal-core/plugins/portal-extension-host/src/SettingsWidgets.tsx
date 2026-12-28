import { Box, PasswordField, TextField } from '@backstage/ui';
import { getDefaultRegistry } from '@rjsf/core';
import { ariaDescribedByIds, getUiOptions, hasWidget } from '@rjsf/utils';
import type { FieldTemplateProps, WidgetProps } from '@rjsf/utils';

const { templates, widgets } = getDefaultRegistry();
const DefaultFieldTemplate = templates.FieldTemplate;

function canUseBuiText(
  schema: WidgetProps['schema'],
  options: WidgetProps['options'],
) {
  return (
    schema.type === 'string' &&
    !Array.isArray(schema.examples) &&
    !options.inputType
  );
}

function settingsTextProps(props: WidgetProps) {
  const { id, label, name, value, options } = props;
  return {
    label: props.hideLabel ? undefined : label,
    'aria-label': props.hideLabel ? label : undefined,
    'aria-describedby': ariaDescribedByIds(id),
    name,
    value: value ?? '',
    description: options.description ?? props.schema.description,
    placeholder: props.placeholder,
    isDisabled: props.disabled,
    isReadOnly: props.readonly,
    isRequired: props.required,
    isInvalid: !props.hideError && Boolean(props.rawErrors?.length),
    autoFocus: props.autofocus,
    onChange: (text: string) => props.onChange(text || options.emptyValue),
    onBlur: () => props.onBlur(id, value),
    onFocus: () => props.onFocus(id, value),
  };
}

export const settingsWidgets = {
  TextWidget: (props: WidgetProps) =>
    canUseBuiText(props.schema, props.options) ? (
      <TextField {...settingsTextProps(props)} />
    ) : (
      <widgets.TextWidget {...props} />
    ),
  PasswordWidget: (props: WidgetProps) =>
    canUseBuiText(props.schema, props.options) ? (
      <PasswordField {...settingsTextProps(props)} />
    ) : (
      <widgets.PasswordWidget {...props} />
    ),
  EmailWidget: (props: WidgetProps) =>
    canUseBuiText(props.schema, props.options) ? (
      <TextField {...settingsTextProps(props)} type="email" />
    ) : (
      <widgets.EmailWidget {...props} />
    ),
  URLWidget: (props: WidgetProps) =>
    canUseBuiText(props.schema, props.options) ? (
      <TextField {...settingsTextProps(props)} type="url" />
    ) : (
      <widgets.URLWidget {...props} />
    ),
};

const buiTextWidgets = new Set([
  'text',
  'password',
  'email',
  'uri',
  'hostname',
  'ipv4',
  'ipv6',
  ...Object.keys(settingsWidgets),
]);

export function SettingsFieldTemplate(props: FieldTemplateProps) {
  const { schema, registry, uiSchema, displayLabel, hidden } = props;
  const options = getUiOptions(uiSchema);
  let defaultWidget = registry.schemaUtils.isSelect(schema) ? 'select' : 'text';
  if (schema.format && hasWidget(schema, schema.format, registry.widgets)) {
    defaultWidget = schema.format;
  }
  const widget = options.widget ?? defaultWidget;
  const usesBuiLabel =
    canUseBuiText(schema, options) &&
    !options.field &&
    typeof widget === 'string' &&
    buiTextWidgets.has(widget);
  if (hidden) return <DefaultFieldTemplate {...props} />;
  return (
    <Box mb="3">
      <DefaultFieldTemplate
        {...props}
        displayLabel={displayLabel && !usesBuiLabel}
      />
    </Box>
  );
}
