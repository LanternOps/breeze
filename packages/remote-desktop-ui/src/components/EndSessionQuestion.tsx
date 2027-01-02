import { useEffect, useId, useRef, type KeyboardEvent } from 'react';
import { useViewerStrings } from '../strings/StringsContext';

interface Props {
  onKeep: () => void;
  onEnd: () => void;
}

/** Asked when "End session" would cut off a paste or a clipboard transfer. */
export function EndSessionQuestion({ onKeep, onEnd }: Props) {
  const strings = useViewerStrings();
  const titleId = useId();
  const textId = useId();
  const keepRef = useRef<HTMLButtonElement>(null);
  const endRef = useRef<HTMLButtonElement>(null);

  // On "Keep": a key that was meant for the remote must not end the session.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    keepRef.current?.focus();
    return () => before?.focus?.();
  }, []);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') onKeep();
    if (e.key !== 'Tab') return;
    // Two buttons: Tab goes from one to the other, in both directions.
    e.preventDefault();
    (document.activeElement === keepRef.current ? endRef : keepRef).current?.focus();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={textId}
      onKeyDown={onKeyDown}
      className="absolute inset-0 z-50 flex items-center justify-center bg-black/60 p-3"
    >
      <div className="w-full max-w-sm rounded-lg border border-gray-700 bg-gray-900 p-6 shadow-xl">
        <h3 id={titleId} className="mb-2 text-base font-semibold text-gray-100">{strings.endQuestionTitle}</h3>
        <p id={textId} className="mb-4 text-sm text-gray-400">{strings.endQuestionText}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button
            ref={keepRef}
            type="button"
            onClick={onKeep}
            className="rounded bg-gray-700 px-3 py-1.5 text-sm text-white hover:bg-gray-600"
          >
            {strings.endQuestionKeep}
          </button>
          <button
            ref={endRef}
            type="button"
            data-testid="end-session-confirm"
            onClick={onEnd}
            className="rounded bg-red-700 px-3 py-1.5 text-sm text-white hover:bg-red-600"
          >
            {strings.endSession}
          </button>
        </div>
      </div>
    </div>
  );
}
