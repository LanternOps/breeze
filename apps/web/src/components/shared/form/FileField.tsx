import { useId, useRef, useState, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { cn, formatBytes } from '@/lib/utils';

/** Far above any import the server takes in one go, and still quick to read in a browser. */
export const FILE_FIELD_MAX_BYTES = 10 * 1024 * 1024;

interface Props {
  /** What to choose, e.g. "Drop a CSV file here or click to browse". Names the input. */
  prompt: string;
  hint?: string;
  /** The file in use, as the page knows it. Shown in the area and read out. */
  fileName: string | null;
  /** The text of a file that was chosen or dropped, and that may be used here. */
  onText: (text: string, file: File) => void;
  /** Endings that are taken, in lower case with the dot. */
  extensions?: readonly string[];
  /** Media types for the file picker, beside the endings. */
  mediaTypes?: readonly string[];
  maxBytes?: number;
  disabled?: boolean;
  /** `<prefix>-dropzone`, `<prefix>-file-input`, `<prefix>-file-error`. */
  testIdPrefix: string;
  className?: string;
}

/**
 * The one field for a text file that is read in the browser, such as a CSV.
 *
 * The input is a real one that is only hidden from view, never `display: none`:
 * Tab reaches it, and Enter or Space opens the file picker. The whole area is its
 * label, so a click needs no script. A file that cannot be used is refused beside
 * the field, and the file in use stays.
 */
export function FileField({
  prompt,
  hint,
  fileName,
  onText,
  extensions = ['.csv'],
  mediaTypes = ['text/csv'],
  maxBytes = FILE_FIELD_MAX_BYTES,
  disabled = false,
  testIdPrefix,
  className,
}: Props) {
  const { t } = useTranslation('common');
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  /** The newest choice; a slower read of an earlier file is dropped. */
  const choiceSeq = useRef(0);
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function refuse(message: string) {
    setError(message);
    // The browser would go on naming the refused file as the chosen one.
    if (inputRef.current) inputRef.current.value = '';
  }

  async function take(file: File) {
    const seq = ++choiceSeq.current;
    const name = file.name;
    setError(null);
    // The picker can be told to show every file, and a drop never asks it.
    if (!extensions.some((ending) => name.toLowerCase().endsWith(ending))) {
      refuse(t('fileField.wrongType', { name, types: extensions.join(', ') }));
      return;
    }
    if (file.size > maxBytes) {
      refuse(t('fileField.tooLarge', { name, max: formatBytes(maxBytes) }));
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch (err) {
      // Moved, renamed or locked between choosing and reading.
      console.warn('[FileField] file read failed', err);
      if (seq === choiceSeq.current) refuse(t('fileField.unreadable', { name }));
      return;
    }
    if (seq === choiceSeq.current) onText(text, file);
  }

  function handleDrop(e: DragEvent<HTMLLabelElement>) {
    // Also while disabled: the browser would leave the page and open the file.
    e.preventDefault();
    setDragActive(false);
    const file = e.dataTransfer.files?.[0];
    if (!file || disabled) return;
    if (inputRef.current) inputRef.current.value = '';
    void take(file);
  }

  const describedBy = [hint && `${id}-hint`, `${id}-file`, error && `${id}-error`].filter(Boolean).join(' ');

  return (
    <div className={className}>
      <label
        data-testid={`${testIdPrefix}-dropzone`}
        onDragOver={(e) => { e.preventDefault(); if (!disabled) setDragActive(true); }}
        onDragLeave={() => setDragActive(false)}
        onDrop={handleDrop}
        className={cn(
          'relative flex flex-col items-center justify-center rounded-md border border-dashed px-4 py-6 text-center text-sm',
          'focus-within:ring-2 focus-within:ring-ring',
          disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
          dragActive ? 'border-primary bg-primary/5' : 'border-border text-muted-foreground',
        )}
      >
        <input
          ref={inputRef}
          type="file"
          accept={[...extensions, ...mediaTypes].join(',')}
          disabled={disabled}
          aria-labelledby={`${id}-prompt`}
          aria-describedby={describedBy}
          aria-invalid={error ? true : undefined}
          data-testid={`${testIdPrefix}-file-input`}
          className="sr-only"
          // Emptied before the picker opens, so the same file can be chosen again.
          onClick={(e) => { e.currentTarget.value = ''; }}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void take(file);
          }}
        />
        <span id={`${id}-prompt`} className={fileName ? 'sr-only' : undefined}>{prompt}</span>
        <span id={`${id}-file`} role="status" className="max-w-full break-words font-medium text-foreground">
          {fileName && <><span className="sr-only">{t('fileField.chosen')}</span>{' '}{fileName}</>}
        </span>
        {hint && <span id={`${id}-hint`} className="mt-1 text-xs">{hint}</span>}
      </label>
      {error && (
        <p
          id={`${id}-error`}
          role="alert"
          data-testid={`${testIdPrefix}-file-error`}
          className="mt-2 break-words text-xs text-destructive-ink"
        >
          {error}
        </p>
      )}
    </div>
  );
}
