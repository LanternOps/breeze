import { useTranslation } from 'react-i18next';

interface InheritedFieldProps {
  id: string;
  /** The accessible name. When hideLabel is set, this is REQUIRED to be a
   *  real, non-empty description (e.g. "Urgent — response SLA") — it still
   *  drives aria-label, so an empty string leaves the input with no
   *  accessible name at all. */
  label: string;
  /** The org's own override value, or '' when blank (= inherit). */
  value: string;
  onChange: (value: string) => void;
  /** The resolved inherited value to DISPLAY when value is blank — never just
   *  the word "inherit". null = no inherited value is configured either. */
  inheritedValue: string | null;
  /** Where the inherited value comes from, e.g. "Partner default", "Category default". */
  inheritedSource: string;
  disabled?: boolean;
  type?: 'text' | 'number';
  /** The keyboard a phone offers, for a number kept in a text field. */
  inputMode?: 'decimal' | 'numeric';
  min?: number;
  max?: number;
  step?: string;
  /** Skip rendering the visible <label> (e.g. inside a compact table cell that
   *  already carries a row label) while keeping the association for a11y via
   *  aria-label={label} — callers MUST pass a real, non-empty `label` when
   *  using this, not ''. */
  hideLabel?: boolean;
  /** Override the default full-width input sizing (e.g. 'w-28' for a compact
   *  table cell). Defaults to 'w-full'. */
  inputWidthClassName?: string;
  'data-testid'?: string;
  /** Passed straight through to the <input> for a caller-owned validation error
   *  (e.g. a URL scheme check) that lives outside this component. */
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
  /** What is wrong with the value: shown at the field, and announced with it. */
  error?: string;
}

/**
 * Shared "one way to inherit" control (settings-consolidation audit rule 4):
 * blank = inherit, and the field always shows the inherited VALUE (via
 * placeholder) plus its source — never just the word "inherit".
 */
export default function InheritedField({
  id,
  label,
  value,
  onChange,
  inheritedValue,
  inheritedSource,
  disabled,
  type = 'text',
  inputMode,
  min,
  max,
  step,
  hideLabel,
  inputWidthClassName = 'w-full',
  ariaInvalid,
  ariaDescribedBy,
  error,
  ...rest
}: InheritedFieldProps) {
  const { t } = useTranslation('common');
  const testId = rest['data-testid'];
  const isInheriting = value.trim() === '';

  return (
    <div>
      {hideLabel ? null : (
        <label className="text-sm font-medium" htmlFor={id}>
          {label}
        </label>
      )}
      <input
        id={id}
        type={type}
        inputMode={inputMode}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        placeholder={inheritedValue ?? undefined}
        aria-label={hideLabel ? label : undefined}
        aria-invalid={ariaInvalid || !!error || undefined}
        aria-describedby={[ariaDescribedBy, error ? `${id}-error` : null].filter(Boolean).join(' ') || undefined}
        data-testid={testId}
        className={`mt-1 ${inputWidthClassName} rounded-md border bg-background px-3 py-1.5 text-sm disabled:opacity-50`}
      />
      {error && (
        <p id={`${id}-error`} role="alert" className="mt-1 text-xs text-destructive" data-testid={testId ? `${testId}-error` : undefined}>
          {error}
        </p>
      )}
      {isInheriting ? (
        inheritedValue !== null ? (
          <p className="mt-1 break-words text-xs text-muted-foreground">
            {t('inheritedField.inheritsFrom', { source: inheritedSource })}
          </p>
        ) : (
          <p className="mt-1 break-words text-xs text-muted-foreground">
            {t('inheritedField.noneConfigured', { source: inheritedSource })}
          </p>
        )
      ) : inheritedValue !== null ? (
        <p className="mt-1 break-words text-xs text-muted-foreground">
          {t('inheritedField.overridingWithValue', { source: inheritedSource, value: inheritedValue })}
        </p>
      ) : (
        <p className="mt-1 break-words text-xs text-muted-foreground">
          {t('inheritedField.overriding', { source: inheritedSource })}
        </p>
      )}
    </div>
  );
}
