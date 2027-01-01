import { forwardRef, useId, useImperativeHandle, useRef, type ClipboardEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

export const CODE_LENGTH = 6;
export const emptyCode = (): string[] => Array<string>(CODE_LENGTH).fill('');

export type CodeBoxesHandle = {
  /** For the next code: what is typed from there replaces what is in the boxes. */
  focusFirst: () => void;
};

type CodeBoxesProps = {
  label: string;
  digits: string[];
  onChange: (digits: string[]) => void;
  /**
   * The code is being checked. Read-only and not disabled: a disabled box loses
   * the focus, and the person with it.
   */
  busy?: boolean;
  /** Ids of the help and of the error that belong to the code. */
  describedBy?: string;
  autoFocus?: boolean;
  testIdPrefix?: string;
};

/** The six boxes for a code: one group with a name, and each box with its place in it. */
const CodeBoxes = forwardRef<CodeBoxesHandle, CodeBoxesProps>(function CodeBoxes(
  { label, digits, onChange, busy = false, describedBy, autoFocus, testIdPrefix },
  ref,
) {
  const { t } = useTranslation('auth');
  const labelId = useId();
  const boxes = useRef<Array<HTMLInputElement | null>>([]);

  const focusBox = (index: number) => {
    boxes.current[index]?.focus();
    boxes.current[index]?.select();
  };
  useImperativeHandle(ref, () => ({ focusFirst: () => focusBox(0) }), []);

  const clear = (index: number) => onChange(digits.map((digit, at) => (at === index ? '' : digit)));

  /** One digit, or as many as a paste or a password manager puts into one box. */
  const fill = (index: number, value: string) => {
    if (busy) return;
    const typed = value.replace(/\D/g, '').slice(0, CODE_LENGTH - index);
    if (!typed) {
      clear(index);
      return;
    }
    onChange(digits.map((digit, at) => typed[at - index] ?? digit));
    focusBox(Math.min(index + typed.length, CODE_LENGTH - 1));
  };

  /** React reports no change when the box holds that digit already; the person goes on all the same. */
  const handleSameDigit = (index: number, value: string) => {
    if (!busy && value !== '' && value === digits[index]) focusBox(Math.min(index + 1, CODE_LENGTH - 1));
  };

  const handleKeyDown = (index: number, event: KeyboardEvent<HTMLInputElement>) => {
    // A digit takes the place of the one in the box, wherever the cursor stands:
    // a full box would swallow it.
    if (!busy && /^\d$/.test(event.key)) event.currentTarget.select();
    if (busy || event.key !== 'Backspace' || digits[index] !== '' || index === 0) return;
    clear(index - 1);
    focusBox(index - 1);
  };

  const handlePaste = (index: number, event: ClipboardEvent<HTMLInputElement>) => {
    event.preventDefault();
    fill(index, event.clipboardData.getData('text'));
  };

  return (
    <>
      <span id={labelId} className="text-sm font-medium">{label}</span>
      <div role="group" aria-labelledby={labelId} aria-describedby={describedBy} className="flex items-center gap-2">
        {digits.map((digit, index) => (
          <input
            key={index}
            data-testid={testIdPrefix && `${testIdPrefix}-${index}`}
            ref={(element) => { boxes.current[index] = element; }}
            autoFocus={autoFocus && index === 0}
            aria-label={t('codeBoxes.digit', { position: index + 1, total: CODE_LENGTH })}
            inputMode="numeric"
            autoComplete={index === 0 ? 'one-time-code' : 'off'}
            className="h-11 w-11 rounded-md border bg-background text-center text-lg tracking-widest focus:outline-hidden focus:ring-2 focus:ring-ring"
            maxLength={1}
            value={digit}
            onChange={(event) => fill(index, event.target.value)}
            onInput={(event) => handleSameDigit(index, event.currentTarget.value)}
            onKeyDown={(event) => handleKeyDown(index, event)}
            onPaste={(event) => handlePaste(index, event)}
            readOnly={busy}
          />
        ))}
      </div>
    </>
  );
});

export default CodeBoxes;
