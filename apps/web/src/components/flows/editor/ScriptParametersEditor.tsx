import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { isBoundParameter, parameterBindingKey, parameterSource, runtimeParameters, type ScriptParameter } from '../../scripts/ScriptFormSchema';
import { freeName, nameProblems, shownName, takeOver, type ParameterValues, type TypedNames } from './scriptParameterNames';

const field = 'w-full min-w-0 rounded-md border bg-background px-3 py-2 text-sm disabled:opacity-60';
const removeButton = 'shrink-0 rounded border px-2 py-1 text-xs';
const hintText = 'text-xs text-muted-foreground';

export interface ScriptParametersEditorProps {
  testId: string;
  parameters: ParameterValues;
  /** The parameters of the chosen script; null while they are not known. */
  own: readonly ScriptParameter[] | null;
  typed: TypedNames;
  readOnly: boolean;
  onChange: (next: { parameters: ParameterValues; typed: TypedNames }) => void;
}

/**
 * The parameters of a script action: a field for each one the script asks for,
 * then the ones that only the flow has, as name and value. Those are kept and
 * marked, never dropped: the script may still use them in its text.
 *
 * Not `ScriptParametersForm`: a flow also holds values as text ("false", a
 * number, `{{…}}`), which its checkbox and number field would show as something else.
 */
export function ScriptParametersEditor({ testId, parameters, own, typed, readOnly, onChange }: ScriptParametersEditorProps) {
  const { t } = useTranslation('flows');
  const { t: ts } = useTranslation('scripts');
  const id = useId();
  const reserved = (own ?? []).map((parameter) => parameter.name);
  const rows = Object.keys(parameters).filter((name) => !reserved.includes(name));
  const problems = nameProblems(parameters, typed, reserved);

  const change = (next: ParameterValues, names: TypedNames = typed) => onChange(takeOver(next, names, reserved));
  const set = (name: string, value: string | number | boolean) => change({ ...parameters, [name]: value });
  const remove = (name: string) => {
    const { [name]: _drop, ...rest } = parameters;
    change(rest);
  };

  return (
    <div className="min-w-0 space-y-3 md:col-span-3" data-testid={testId}>
      <p className="text-sm font-medium">{t('flowEditor.form.actions.parameters')}</p>

      {reserved.length > 0 && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {runtimeParameters(own ?? []).map((parameter) => (
            <OwnParameter
              key={parameter.name}
              id={`${id}-${parameter.name}`}
              parameter={parameter}
              value={Object.prototype.hasOwnProperty.call(parameters, parameter.name) ? parameters[parameter.name] : undefined}
              readOnly={readOnly}
              // Without an answer the script uses its default; an empty text would replace it.
              onChange={(value) => (value === '' ? remove(parameter.name) : set(parameter.name, value))}
            />
          ))}
          {(own ?? []).filter(isBoundParameter).map((parameter) => (
            <div key={parameter.name} className="min-w-0 space-y-1 text-sm" data-testid={`${testId.replace(/s$/, '')}-${parameter.name}`}>
              <p className="break-words font-mono font-medium">{parameter.name}</p>
              <p className={hintText}>
                {ts(/* i18n-dynamic */ `scriptParametersForm.suppliedBy.${parameterSource(parameter)}`, { key: parameterBindingKey(parameter) ?? parameter.name })}
              </p>
              {Object.prototype.hasOwnProperty.call(parameters, parameter.name) && (
                <div className="flex items-start gap-2">
                  <p className={`${hintText} min-w-0 break-words`}>{t('flowEditor.form.actions.parameterUnused', { value: String(parameters[parameter.name]) })}</p>
                  <button type="button" className={removeButton} disabled={readOnly} aria-label={`${t('flowEditor.form.remove')}: ${parameter.name}`} onClick={() => remove(parameter.name)}>
                    {t('flowEditor.form.remove')}
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {rows.map((name, i) => {
        const problem = problems.get(name);
        const describedBy = [problem && `${id}-problem-${i}`, own && `${id}-extra-${i}`].filter(Boolean).join(' ') || undefined;
        return (
          // By place: a name that is taken over must not draw its field anew.
          <div key={i} className="space-y-1">
            <div className="flex items-center gap-2">
              <input
                className={`${field} font-mono ${problem ? 'border-destructive' : ''}`}
                aria-label={t('flowEditor.form.actions.parameterName')}
                aria-invalid={problem !== undefined}
                aria-describedby={describedBy}
                value={shownName(typed, name)}
                disabled={readOnly}
                onChange={(e) => change(parameters, { ...typed, [name]: e.target.value })}
              />
              <input className={field} aria-label={t('flowEditor.form.actions.parameterValue')} value={String(parameters[name])} disabled={readOnly} onChange={(e) => set(name, e.target.value)} />
              <button type="button" className={removeButton} disabled={readOnly} aria-label={`${t('flowEditor.form.remove')}: ${shownName(typed, name)}`} onClick={() => remove(name)}>
                {t('flowEditor.form.remove')}
              </button>
            </div>
            {problem && (
              <p id={`${id}-problem-${i}`} role="alert" className="text-xs text-destructive">
                {problem === 'taken' ? t('flowEditor.form.actions.parameterNameTaken') : t('flowEditor.form.actions.parameterNameInvalid')}
              </p>
            )}
            {own && <p id={`${id}-extra-${i}`} className={hintText}>{t('flowEditor.form.actions.parameterExtra')}</p>}
          </div>
        );
      })}

      {!readOnly && (
        <button type="button" className="rounded border px-2 py-1 text-xs" onClick={() => set(freeName(parameters, typed, reserved), '')}>
          {t('flowEditor.form.actions.parameterAdd')}
        </button>
      )}
    </div>
  );
}

/** One parameter of the script, with its type, its required mark and its default. */
function OwnParameter({ id, parameter, value, readOnly, onChange }: {
  id: string;
  parameter: ScriptParameter;
  value: string | number | boolean | undefined;
  readOnly: boolean;
  onChange: (value: string | boolean) => void;
}) {
  const { t } = useTranslation('flows');
  const { t: ts } = useTranslation('scripts');
  const { t: tc } = useTranslation('common');
  const text = value === undefined ? '' : String(value);
  const fallback = parameter.defaultValue?.trim() ? parameter.defaultValue : null;
  const missing = Boolean(parameter.required) && fallback === null && text.trim() === '';
  // A `{{…}}` value is filled in by the run.
  const notNumber = parameter.type === 'number' && text.trim() !== '' && !text.includes('{{') && !Number.isFinite(Number(text));
  const options = parameter.type === 'boolean'
    ? [{ value: 'true', label: tc('labels.yes') }, { value: 'false', label: tc('labels.no') }]
    : (parameter.options ?? '').split(',').map((o) => o.trim()).filter(Boolean).map((o) => ({ value: o, label: o }));
  const choice = parameter.type === 'boolean' || (parameter.type === 'select' && options.length > 0);
  const common = {
    id,
    className: `${field} ${notNumber ? 'border-destructive' : ''}`,
    disabled: readOnly,
    required: Boolean(parameter.required),
    'aria-invalid': notNumber,
    'aria-describedby': `${id}-hint`,
    value: text,
  };
  const hint = notNumber ? ts('scriptParametersForm.validation.number', { name: parameter.name })
    : missing ? ts('scriptParametersForm.validation.required', { name: parameter.name })
      : value === '' ? t('flowEditor.form.actions.parameterEmpty')
        : fallback !== null ? t('flowEditor.form.actions.parameterDefault', { value: fallback }) : null;

  return (
    <div className="min-w-0 space-y-1 text-sm">
      <label htmlFor={id} className="block break-words">
        <span className="font-mono font-medium">{parameter.name}</span>
        {parameter.required && <span className="text-destructive" aria-hidden="true"> *</span>}{' '}
        <span className={hintText}>{ts(/* i18n-dynamic */ `scriptForm.parameterTypes.${parameter.type}`)}</span>
      </label>
      {choice ? (
        <select {...common} onChange={(e) => onChange(parameter.type === 'boolean' && (e.target.value === 'true' || e.target.value === 'false') ? e.target.value === 'true' : e.target.value)}>
          <option value="">{t('flowEditor.form.actions.parameterUnset')}</option>
          {text !== '' && !options.some((o) => o.value === text) && <option value={text}>{text}</option>}
          {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      ) : (
        <input {...common} type="text" inputMode={parameter.type === 'number' ? 'decimal' : undefined} onChange={(e) => onChange(e.target.value)} />
      )}
      <p id={`${id}-hint`} className={`break-words text-xs ${notNumber ? 'text-destructive' : 'text-muted-foreground'}`}>{hint}</p>
    </div>
  );
}
