import { useId, useState, type InputHTMLAttributes } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'onBlur' | 'type' | 'min' | 'max'>;

/**
 * A whole-number field that keeps the text as it is typed. A number inside the
 * range is reported at once; one outside it is corrected when the field is
 * left, which the field then says along with its limits. An empty field shows
 * the number it had. Correcting at every key turned 14 (smallest allowed 7)
 * into 74. `min` and `max` are the limits of the API schema.
 */
export function NumberInput({
  value,
  min,
  max,
  onValueChange,
  ...rest
}: InputProps & {
  value: number | null | undefined;
  min: number;
  max: number;
  onValueChange: (value: number) => void;
}) {
  const { t } = useTranslation('policies');
  const noteId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [corrected, setCorrected] = useState<{ typed: string; to: number } | null>(null);
  // Gone when the value is another one by now, as after Discard.
  const note = corrected && corrected.to === value ? corrected : null;
  return (
    <>
    <input
      {...rest}
      type="number"
      aria-describedby={note ? noteId : rest['aria-describedby']}
      min={min}
      max={max}
      value={draft ?? value ?? ''}
      onChange={(e) => {
        const text = e.target.value;
        setDraft(text);
        setCorrected(null);
        const typed = Number(text);
        if (text.trim() !== '' && Number.isInteger(typed) && typed >= min && typed <= max) onValueChange(typed);
      }}
      onBlur={() => {
        if (draft === null) return;
        setDraft(null);
        const typed = Number(draft);
        if (draft.trim() === '' || !Number.isFinite(typed)) return;
        const to = Math.max(min, Math.min(max, Math.round(typed)));
        if (to !== typed) setCorrected({ typed: draft, to });
        if (to !== value) onValueChange(to);
      }}
    />
    {note && (
      <p id={noteId} role="status" data-testid="number-corrected" className="mt-1 text-xs text-warning-ink">
        {t('configurationPolicies.featureTabs.numberInput.corrected', { typed: note.typed, to: note.to, min, max })}
      </p>
    )}
    </>
  );
}

/** A comma-separated list that keeps the text as it is typed, commas and spaces included. */
export function CommaListInput({
  value,
  onValueChange,
  ...rest
}: InputProps & { value: unknown; onValueChange: (value: string[]) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      {...rest}
      value={draft ?? (Array.isArray(value) ? value.join(', ') : '')}
      onChange={(e) => {
        setDraft(e.target.value);
        onValueChange(e.target.value.split(',').map((s) => s.trim()).filter(Boolean));
      }}
      onBlur={() => setDraft(null)}
    />
  );
}
