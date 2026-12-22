import { useEffect, useRef, useState } from 'react';
import { useFormContext, type FieldValues } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { APPLICATION_INFO_EVENT_PROVIDERS, eventLogCollectionGap, type MonitorKind } from '@breeze/shared';
import { fetchAllScripts } from '@/lib/scriptsFetch';
import { UnlistedOption } from '../automations/ActionsEditor';
import { MONITOR_KIND_FIELDS, NETWORK_CHECK_TARGET_DEFAULTS, NO_SCRIPT_ID, formatIntList, parseIntList, type KindField } from './monitorKindFields';
import { CompositeConditionFields } from './MonitorAuthoringFields';

/**
 * Which translated-option namespace a select field's values live under.
 * Keyed by `field.key` alone, EXCEPT where two kinds reuse the same schema
 * key for a differently-shaped enum — `antivirus.check` and
 * `backup_continuity.check` both author into a field literally named `check`
 * (#5291), so those two are keyed `${kind}:${key}` and looked up first.
 */
export const SELECT_OPTION_NAMESPACE: Record<string, string> = {
  category: 'eventCategories',
  level: 'eventLevels',
  resource: 'resources',
  direction: 'directions',
  errorType: 'directions',
  match: 'compositeMatch',
  presence: 'presences',
  checkType: 'checkTypes',
  'network_check:method': 'httpMethods',
  'network_check:recordType': 'dnsRecordTypes',
  'antivirus:check': 'antivirusChecks',
  'backup_continuity:check': 'backupChecks',
  'hardware_health:componentTypes': 'monitors.fields.hardware_health.componentTypeOptions',
  'hardware_health:minHealth': 'monitors.fields.hardware_health.minHealthOptions',
  'time_sync:findings': 'monitors.fields.time_sync.findingOptions',
};

interface FetchedScript {
  id: string;
  name: string;
}

export interface MonitorConditionFieldsProps {
  kind: MonitorKind;
  /** react-hook-form path prefix for the condition object, e.g. 'condition'. */
  name: string;
  /**
   * `data-testid` per field key, and for `collection-warning`. For a second copy
   * of a kind's fields on the same page, whose ids would otherwise collide.
   */
  testIdFor?: (key: string) => string;
}

/**
 * Renders one kind's condition inputs from `MONITOR_KIND_FIELDS` (#5289) —
 * one field-map-driven renderer instead of hand-coding 13 kind-specific forms.
 * Reads/writes through `useFormContext()`; the parent must wrap in `<FormProvider>`.
 */
export default function MonitorConditionFields(props: MonitorConditionFieldsProps) {
  return props.kind === 'composite' ? (
    <CompositeConditionFields name={props.name} />
  ) : (
    <ScalarConditionFields {...props} />
  );
}

/** Everything MonitorConditionFields did before composite existed (#5289). */
function ScalarConditionFields({ kind, name, testIdFor }: MonitorConditionFieldsProps) {
  const { t } = useTranslation('monitoring');
  const fieldTestId = testIdFor ?? ((key: string) => `condition-field-${key}`);
  const { register, watch, setValue, formState: { errors } } = useFormContext<FieldValues>();
  const fields = MONITOR_KIND_FIELDS[kind];

  // `name` is a dotted react-hook-form path (`condition`, or
  // `condition.children.0.condition` for a composite child) — `formState.errors`
  // is a NESTED object keyed by path segment, not a flat dotted string, so a
  // plain `errors[name]` lookup only ever resolves for a single-segment name.
  // Walk the path instead.
  const conditionErrors =
    (name.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], errors) as
      | Record<string, { message?: string } | undefined>
      | undefined) ?? {};
  // Composite children share the SAME kind (e.g. two `cpu` children), which
  // would otherwise render duplicate `id`/`htmlFor` pairs across sibling
  // instances of this component — scope every element id by the full form
  // path instead of the bare field key.
  const fieldId = (key: string) => `${name.replaceAll('.', '-')}-${key}`;

  // One subscription for the whole condition object rather than one `watch()`
  // call per `showWhen` field — the field list (and therefore how many
  // fields would need watching) varies by `kind`, and calling a hook a
  // variable number of times per render breaks the rules of hooks.
  const conditionValues = (watch(name) as Record<string, unknown> | undefined) ?? {};
  // #8174 — Information/Warning Application events reach the server only from
  // the agent's provider allowlist; flag a rule that targets anything else
  // before it is saved (the API returns the same check as `warnings`).
  // The editor knows built-ins only; the save response also checks providers in scoped policies.
  const collectionGap = kind === 'event_log' ? eventLogCollectionGap(conditionValues) : null;
  const isVisible = (field: KindField): boolean =>
    !field.showWhen || String(conditionValues[field.showWhen.key] ?? '') === field.showWhen.equals;

  // network_check only (#MSA-1): switching checkType (e.g. ping → HTTP check)
  // must not silently carry over the PREVIOUS type's default target — a
  // stale `8.8.8.8` on an HTTP check reads as a plausible value rather than
  // the ping leftover it is. Only reset when the field still holds a known
  // default (or is empty); a target the user actually typed is left alone.
  const checkType = kind === 'network_check' ? String(conditionValues.checkType ?? '') : undefined;
  const prevCheckTypeRef = useRef(checkType);
  useEffect(() => {
    if (kind !== 'network_check') return;
    const prevCheckType = prevCheckTypeRef.current;
    prevCheckTypeRef.current = checkType;
    if (!checkType || checkType === prevCheckType) return;
    const currentTarget = String(conditionValues.target ?? '');
    const prevDefault = prevCheckType ? NETWORK_CHECK_TARGET_DEFAULTS[prevCheckType] : undefined;
    if (currentTarget === '' || currentTarget === prevDefault) {
      const nextDefault = NETWORK_CHECK_TARGET_DEFAULTS[checkType];
      if (nextDefault !== undefined && nextDefault !== currentTarget) {
        setValue(`${name}.target`, nextDefault, { shouldDirty: true });
      }
    }
    // Only `checkType` should re-trigger this — watching `conditionValues`
    // wholesale (or `name`) would fire on every keystroke in any field.
  }, [checkType]);

  const needsScripts = fields.some((field) => field.kind === 'script');
  const [scripts, setScripts] = useState<FetchedScript[]>([]);
  const [scriptsError, setScriptsError] = useState(false);

  useEffect(() => {
    if (!needsScripts) return;
    let cancelled = false;
    fetchAllScripts<FetchedScript>()
      .then((result) => {
        if (!cancelled) setScripts(result.data);
      })
      .catch(() => {
        if (!cancelled) setScriptsError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [needsScripts]);

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {fields.filter(isVisible).map((field) => {
        const path = `${name}.${field.key}`;
        const label = t(/* i18n-dynamic */ field.labelKey) + (field.unit ? ` (${field.unit})` : '');
        const fieldError = conditionErrors[field.key]?.message;
        const hintId = field.hintKey ? `${fieldId(field.key)}-hint` : undefined;
        const hint = field.hintKey ? (
          <p id={hintId} data-testid={fieldTestId(`hint-${field.key}`)} className="text-xs text-muted-foreground">
            {t(/* i18n-dynamic */ field.hintKey)}
          </p>
        ) : null;

        if (field.kind === 'multiselect') {
          const ns = SELECT_OPTION_NAMESPACE[`${kind}:${field.key}`] ?? SELECT_OPTION_NAMESPACE[field.key];
          return (
            <fieldset
              key={field.key}
              data-testid={`condition-field-${field.key}`}
              className="space-y-2 sm:col-span-2"
              aria-describedby={fieldError ? `condition-error-${field.key}` : undefined}
            >
              <legend className="text-xs font-medium text-muted-foreground">{label}</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {(field.options ?? []).map((option) => {
                  const id = `condition-field-${field.key}-${option}`;
                  return (
                    <label key={option} htmlFor={id} className="flex items-center gap-2 text-sm">
                      <input
                        id={id}
                        data-testid={id}
                        type="checkbox"
                        value={option}
                        className="h-4 w-4 rounded border"
                        {...register(path)}
                      />
                      {t(/* i18n-dynamic */ `${ns}.${option}`, { defaultValue: option })}
                    </label>
                  );
                })}
              </div>
              {hint}
              {fieldError && (
                <p id={`condition-error-${field.key}`} className="text-xs text-destructive">
                  {fieldError}
                </p>
              )}
            </fieldset>
          );
        }

        if (field.kind === 'boolean') {
          return (
            <div key={field.key} className="space-y-1 pt-5">
              <div className="flex items-center gap-2">
                <input
                  id={fieldId(field.key)}
                  data-testid={fieldTestId(field.key)}
                  type="checkbox"
                  className="h-4 w-4 rounded border"
                  aria-describedby={hintId}
                  {...register(path)}
                />
                <label className="text-xs font-medium text-muted-foreground" htmlFor={fieldId(field.key)}>
                  {label}
                </label>
              </div>
              {hint}
            </div>
          );
        }

        if (field.kind === 'script') {
          return (
            <div key={field.key} className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground" htmlFor={fieldId(field.key)}>
                {label}
              </label>
              <select
                id={fieldId(field.key)}
                data-testid={fieldTestId(field.key)}
                aria-describedby={hintId}
                className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register(path)}
                // Explicit `value` (in addition to `register`'s own binding)
                // so the DOM stays in sync with form state even when the
                // matching <option> doesn't exist yet at mount/reset time —
                // e.g. editing a saved script monitor, where `reset()` from
                // the fetched monitor can land before this component's own
                // async `/scripts` fetch has populated the option list.
                // Without this, assigning a value with no matching <option>
                // is a native-select no-op that never gets retried once the
                // option does appear, so the picker silently reverts to the
                // placeholder (#6207).
                value={String(conditionValues[field.key] ?? '')}
              >
                <option value="">{t('fields.scriptSelectPlaceholder')}</option>
                {/* A stored script the list lacks stays selectable, or a blur would clear it. */}
                <UnlistedOption
                  value={conditionValues[field.key] === NO_SCRIPT_ID ? '' : conditionValues[field.key]}
                  items={scripts}
                />
                {scripts.map((script) => (
                  <option key={script.id} value={script.id}>
                    {script.name}
                  </option>
                ))}
              </select>
              {hint}
              {scriptsError && <p className="text-xs text-destructive">{t('fields.scriptLoadError')}</p>}
              {fieldError && <p className="text-xs text-destructive">{fieldError}</p>}
            </div>
          );
        }

        if (field.kind === 'operator') {
          return (
            <div key={field.key} className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground" htmlFor={fieldId(field.key)}>
                {label}
              </label>
              <select
                id={fieldId(field.key)}
                data-testid={fieldTestId(field.key)}
                aria-describedby={hintId}
                className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register(path)}
              >
                {(['gt', 'gte', 'lt', 'lte', 'eq', 'neq'] as const).map((op) => (
                  <option key={op} value={op}>
                    {t(/* i18n-dynamic */ `operators.${op}`)}
                  </option>
                ))}
              </select>
              {hint}
            </div>
          );
        }

        if (field.kind === 'select') {
          return (
            <div key={field.key} className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground" htmlFor={fieldId(field.key)}>
                {label}
              </label>
              <select
                id={fieldId(field.key)}
                data-testid={fieldTestId(field.key)}
                aria-describedby={hintId}
                className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register(path)}
              >
                {(field.options ?? []).map((opt) => {
                  const ns =
                    SELECT_OPTION_NAMESPACE[`${kind}:${field.key}`] ?? SELECT_OPTION_NAMESPACE[field.key] ?? 'directions';
                  return (
                    <option key={opt} value={opt}>
                      {t(/* i18n-dynamic */ `${ns}.${opt}`, { defaultValue: opt })}
                    </option>
                  );
                })}
              </select>
              {hint}
            </div>
          );
        }

        if (field.kind === 'intList') {
          const rawValue = conditionValues[field.key];
          return (
            <div key={field.key} className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground" htmlFor={fieldId(field.key)}>
                {label}
              </label>
              <IntListInput
                id={fieldId(field.key)}
                testId={fieldTestId(field.key)}
                describedBy={hintId}
                value={rawValue}
                invalidMessage={
                  typeof rawValue === 'string' || (Array.isArray(rawValue) && rawValue.some((n) => n < 0 || n > 65535))
                    ? t('fields.eventIdsInvalid')
                    : undefined
                }
                onChange={(next) => setValue(path, next, { shouldDirty: true, shouldValidate: true })}
              />
              {hint}
              {fieldError && <p className="text-xs text-destructive">{fieldError}</p>}
            </div>
          );
        }

        return (
          <div key={field.key} className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground" htmlFor={fieldId(field.key)}>
              {label}
            </label>
            <input
              id={fieldId(field.key)}
              data-testid={fieldTestId(field.key)}
              type={field.kind === 'number' ? 'number' : 'text'}
              min={field.min}
              max={field.max}
              step={field.step ?? (field.kind === 'number' ? 1 : undefined)}
              aria-describedby={hintId}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register(
                path,
                field.kind === 'number'
                  // `valueAsNumber` turns an emptied field into NaN, not
                  // undefined — for an `optional()` condition field (most of
                  // them), that serializes as `condition.<key>: null`, which
                  // the wire schema rejects (optional accepts an ABSENT key,
                  // not an explicit null), surfacing only as a generic
                  // "Save failed" banner with no field pointed at. Map an
                  // empty value to undefined so JSON.stringify drops the key
                  // entirely, same as never having touched the field.
                  // react-hook-form also runs `setValueAs` over the
                  // registered default (not only live DOM events) — a kind
                  // whose default condition omits this optional key mounts
                  // it as `undefined`, which must stay undefined rather than
                  // become `Number(undefined)` (NaN).
                  ? { setValueAs: (v: string | number | undefined) => (v === '' || v == null ? undefined : Number(v)) }
                  : {},
              )}
            />
            {hint}
            {fieldError && <p className="text-xs text-destructive">{fieldError}</p>}
          </div>
        );
      })}
      {collectionGap && (
        <p
          className="text-xs text-amber-700 dark:text-amber-400 sm:col-span-2"
          data-testid={testIdFor ? testIdFor('collection-warning') : 'event-log-collection-warning'}
          role="note"
        >
          {collectionGap.reason === 'no_source'
            ? t('fields.eventLogCollectionNoSource', { providers: collectionProviders })
            : t('fields.eventLogCollectionSourceNotCollected', {
                source: collectionGap.source,
                providers: collectionProviders,
              })}
        </p>
      )}
    </div>
  );
}

const collectionProviders = APPLICATION_INFO_EVENT_PROVIDERS.join(', ');

/**
 * Comma-separated integer list (#14799). Keeps the typed text locally so a
 * trailing comma survives while typing; the form holds `number[]` (or the raw
 * text while it is not a valid list, which the schema rejects at save). When the
 * form value changes from outside (an existing monitor loading, a reset), the
 * text is re-derived from it.
 */
function IntListInput(props: {
  id: string;
  testId: string;
  describedBy?: string;
  value: unknown;
  invalidMessage?: string;
  onChange: (next: number[] | string | undefined) => void;
}) {
  const { value, onChange } = props;
  const [text, setText] = useState(() => formatIntList(value));
  useEffect(() => {
    const current = parseIntList(text);
    if (JSON.stringify(current) !== JSON.stringify(value ?? undefined)) setText(formatIntList(value));
    // Only an outside change of the form value should re-derive the text.
  }, [value]);
  return (
    <>
    <input
      id={props.id}
      data-testid={props.testId}
      type="text"
      inputMode="numeric"
      value={text}
      aria-describedby={props.describedBy}
      aria-invalid={props.invalidMessage ? true : undefined}
      className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
      onChange={(e) => {
        setText(e.target.value);
        onChange(parseIntList(e.target.value));
      }}
    />
    {props.invalidMessage && (
      <p data-testid={`${props.testId}-error`} className="text-xs text-destructive">{props.invalidMessage}</p>
    )}
    </>
  );
}
