import { useState, type InputHTMLAttributes } from 'react';

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'onBlur' | 'type' | 'min' | 'max'>;

/**
 * A whole-number field that keeps the text as it is typed. A number inside the
 * range is reported at once; one outside it is corrected when the field is
 * left, and an empty field then shows the number it had. Correcting at every
 * key turned 14 (smallest allowed 7) into 74.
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
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      {...rest}
      type="number"
      min={min}
      max={max}
      value={draft ?? value ?? ''}
      onChange={(e) => {
        const text = e.target.value;
        setDraft(text);
        const typed = Number(text);
        if (text.trim() !== '' && Number.isInteger(typed) && typed >= min && typed <= max) onValueChange(typed);
      }}
      onBlur={() => {
        if (draft === null) return;
        setDraft(null);
        const typed = Number(draft);
        if (draft.trim() === '' || !Number.isFinite(typed)) return;
        const corrected = Math.max(min, Math.min(max, Math.round(typed)));
        if (corrected !== value) onValueChange(corrected);
      }}
    />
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
