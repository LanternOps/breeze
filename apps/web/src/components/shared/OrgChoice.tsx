import { useId, useLayoutEffect, useRef, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { OrgCombobox, inOneLine, type OrgComboboxOption } from '../billing/shared/OrgCombobox';

/** Up to so many the browser's own choice is better: fewer presses, and a phone has a list of its own for it. */
export const SHORT_LIST = 10;

const FIELD = 'h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60';

export interface OrgChoiceProps {
  /** The organizations to choose from, in the order to show them. `detail` tells two of one name apart. */
  options: readonly OrgComboboxOption[];
  /** The chosen id; '' while none is chosen. */
  value: string;
  onChange: (id: string) => void;
  /** The visible label. The part draws it, so that it is always joined to the field. */
  label: string;
  labelClassName?: string;
  /** Said while none is chosen, e.g. "Choose an organization". Not an entry to choose: where a choice can be taken back, give `first` the id ''. */
  unchosen?: string;
  /** An entry above the organizations, e.g. "All organizations", with the value that stands for it. */
  first?: OrgComboboxOption;
  /** What to show for a chosen one that no list held so far: its name, or that the list is still read.
   *  Without one, or with its id, the field says "Unknown organization". */
  chosenName?: string;
  /** Id of the field. Also its test id, unless `testId` is given. */
  id?: string;
  testId?: string;
  disabled?: boolean;
  /** The list is still being read. */
  busy?: boolean;
  invalid?: boolean;
  /** Id of the error or the help that stands below the field. */
  describedBy?: string;
  /** The field itself, to put the focus on it when Save is refused. */
  fieldRef?: RefObject<HTMLElement | null>;
  /** Look of the field. */
  className?: string;
  /** A filter in a bar keeps one line and cuts a long name; a form shows it in full. */
  oneLine?: boolean;
  /** When the list holds something else than organizations. */
  searchPlaceholder?: string;
  noResultsText?: string;
}

/**
 * Chooses an organization in a form or a filter, in place of a `<select>`: the browser's own choice for a
 * short list, and one with a search for a long one.
 */
export function OrgChoice({
  options, value, onChange, label, labelClassName = 'block text-sm font-medium', unchosen, first, chosenName,
  id, testId, disabled, busy, invalid, describedBy, fieldRef, className = FIELD, oneLine = false, searchPlaceholder, noResultsText,
}: OrgChoiceProps) {
  const { t } = useTranslation('common');
  const ownId = useId();
  const fieldId = id ?? ownId;
  const labelId = `${fieldId}-label`;
  const testName = testId ?? fieldId;

  const field = useRef<HTMLElement | null>(null);
  const setField = (el: HTMLElement | null) => {
    field.current = el;
    if (fieldRef) fieldRef.current = el;
  };

  const known = value === first?.id ? first : options.find((option) => option.id === value);
  const lastKnown = useRef(known);
  if (known) lastKnown.current = known;
  const gone: OrgComboboxOption | undefined = known || value === ''
    ? undefined
    : lastKnown.current?.id === value ? lastKnown.current : { id: value, name: chosenName && chosenName !== value ? chosenName : t('layout.org.unknown') };
  const entries = [...(first ? [first] : []), ...(gone ? [gone] : []), ...options];

  const short = options.length <= SHORT_LIST;
  // A list that arrives late can change the one field into the other under the person's focus.
  const hadFocus = typeof document !== 'undefined' && field.current !== null && document.activeElement === field.current;
  useLayoutEffect(() => {
    if (hadFocus) field.current?.focus();
  }, [short]);

  return (
    <>
      <label
        id={labelId}
        htmlFor={fieldId}
        className={labelClassName}
        // As with a <select>: a press on the label puts the focus on the field and opens nothing.
        onClick={short ? undefined : (event) => { event.preventDefault(); if (!disabled) field.current?.focus(); }}
      >
        {label}
      </label>
      {short ? (
        <select
          ref={setField}
          id={fieldId}
          data-testid={testName}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled}
          aria-busy={busy || undefined}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          className={className}
        >
          {/* React shows the first entry for a value that has none, which would be a choice nobody made. */}
          {!known && !gone && <option value="" disabled>{unchosen}</option>}
          {entries.map((option) => <option key={option.id} value={option.id}>{inOneLine(option)}</option>)}
        </select>
      ) : (
        <OrgCombobox
          options={entries}
          value={value}
          // As with a <select>: the same one chosen again is no change, so no form empties what hangs on it.
          onSelect={(chosen) => { if (chosen !== value) onChange(chosen); }}
          label={label}
          id={fieldId}
          labelledBy={labelId}
          testId={testName}
          placeholder={unchosen}
          disabled={disabled}
          invalid={invalid}
          describedBy={describedBy}
          fieldRef={setField}
          fieldClassName={className}
          wraps={!oneLine}
          searchPlaceholder={searchPlaceholder}
          noResultsText={noResultsText}
        />
      )}
    </>
  );
}
