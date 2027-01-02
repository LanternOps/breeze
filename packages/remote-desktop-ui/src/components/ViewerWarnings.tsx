import { useCallback, useState } from 'react';
import { useViewerStrings } from '../strings/StringsContext';

/** What a warning is about. A newer one about the same thing takes its place. */
export type WarningKind = 'paste' | 'input' | 'lock' | 'block' | 'monitor' | 'user';

export interface Warning {
  kind: WarningKind;
  text: string;
}

/** Messages that stay until the operator closes them, or until they are no longer true (#14905). */
export function useWarnings() {
  const [warnings, setWarnings] = useState<readonly Warning[]>([]);
  const dismiss = useCallback((kind: WarningKind) => {
    setWarnings((list) => (list.some((w) => w.kind === kind) ? list.filter((w) => w.kind !== kind) : list));
  }, []);
  const warn = useCallback((kind: WarningKind, text: string) => {
    setWarnings((list) => (list.some((w) => w.kind === kind && w.text === text)
      // Read out once, however often it happens.
      ? list
      : [...list.filter((w) => w.kind !== kind), { kind, text }]));
  }, []);
  const clear = useCallback(() => setWarnings((list) => (list.length > 0 ? [] : list)), []);
  return { warnings, warn, dismiss, clear };
}

/** How long a passing line stays: long enough to notice it and to read it at a slow pace. */
export function noticeTimeMs(text: string): number {
  return Math.max(6_000, 2_000 + text.length * 80);
}

interface Props {
  warnings: readonly Warning[];
  onDismiss: (kind: WarningKind) => void;
}

/** The warnings, in a place that is there before the first one: a screen reader hears of each once. */
export function ViewerWarnings({ warnings, onDismiss }: Props) {
  const strings = useViewerStrings();
  return (
    <div data-testid="viewer-warnings" role="log" className="flex max-w-full flex-col items-end gap-1">
      {warnings.map(({ kind, text }) => (
        <div
          key={kind}
          data-testid="viewer-warning"
          className="pointer-events-auto flex max-w-xl items-start gap-2 rounded border border-amber-700 bg-amber-900/95 px-3 py-2 text-xs text-amber-100 shadow-lg"
        >
          <span className="min-w-0 flex-1 break-words">{text}</span>
          <button
            type="button"
            onClick={() => onDismiss(kind)}
            className="-m-1 shrink-0 rounded p-1 text-amber-400 hover:text-amber-100"
            title={strings.dismiss}
            aria-label={strings.warningDismiss}
          >
            <svg className="h-3 w-3" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <path d="M2 2l8 8M10 2l-8 8" />
            </svg>
          </button>
        </div>
      ))}
    </div>
  );
}
