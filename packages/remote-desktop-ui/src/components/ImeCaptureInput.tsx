// Hidden composition input (W06, #8242). IME and dead-key composition only
// happen in a focused editable element, so while "Type what I see" capture is
// on, keyboard focus sits here instead of on the <video>. Key events are
// handed to the viewer's normal handlers; composition and beforeinput go to
// the CompositionCapture state machine, which decides what is sent as text.
//
// beforeinput is bound natively: React's onBeforeInput is a keypress/textInput
// polyfill without inputType, which the dedupe needs.

import { forwardRef, useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { CompositionCapture } from '../compositionCapture';
import { useViewerStrings } from '../strings/StringsContext';

interface Props {
  capture: CompositionCapture;
  /** True while nothing may be typed: a composition begun then is dropped whole. */
  blocked?: () => boolean;
  /** Text was typed while `blocked`, and is dropped. */
  onDropped?: () => void;
  onKeyDown?: (e: ReactKeyboardEvent) => void;
  onKeyUp?: (e: ReactKeyboardEvent) => void;
  onFocus?: () => void;
  onBlur?: () => void;
}

export const ImeCaptureInput = forwardRef<HTMLTextAreaElement, Props>(function ImeCaptureInput(
  { capture, blocked, onDropped, onKeyDown, onKeyUp, onFocus, onBlur },
  ref,
) {
  const strings = useViewerStrings();
  const localRef = useRef<HTMLTextAreaElement | null>(null);
  const onDroppedRef = useRef(onDropped);
  onDroppedRef.current = onDropped;

  useEffect(() => {
    const el = localRef.current;
    if (!el) return;
    const clear = () => { el.value = ''; };
    let dropping = false;
    const onCompositionStart = () => {
      dropping = blocked?.() ?? false;
      if (!dropping) capture.compositionStart();
    };
    const onCompositionEnd = (e: CompositionEvent) => {
      if (dropping) {
        dropping = false;
        clear();
        if (e.data) onDroppedRef.current?.();
        return;
      }
      capture.compositionEnd(e.data);
      clear();
    };
    const onBeforeInput = (e: Event) => {
      const ie = e as InputEvent;
      if (dropping || blocked?.()) {
        if (!ie.isComposing) {
          e.preventDefault();
          if (ie.data) onDroppedRef.current?.();
        }
        return;
      }
      if (capture.beforeInput(ie.inputType ?? '', ie.data ?? null, ie.isComposing ?? false).preventDefault) {
        e.preventDefault();
      }
    };
    // Belt and braces: anything that still landed outside a composition is
    // cleared so the input never accumulates text.
    const onInput = (e: Event) => {
      if (!(e as InputEvent).isComposing && !capture.composing()) clear();
    };
    el.addEventListener('compositionstart', onCompositionStart);
    el.addEventListener('compositionend', onCompositionEnd);
    el.addEventListener('beforeinput', onBeforeInput);
    el.addEventListener('input', onInput);
    return () => {
      el.removeEventListener('compositionstart', onCompositionStart);
      el.removeEventListener('compositionend', onCompositionEnd);
      el.removeEventListener('beforeinput', onBeforeInput);
      el.removeEventListener('input', onInput);
    };
  }, [capture, blocked]);

  return (
    <textarea
      ref={(el) => {
        localRef.current = el;
        if (typeof ref === 'function') ref(el);
        else if (ref) ref.current = el;
      }}
      data-testid="ime-capture"
      aria-label={strings.keyboardInputLabel}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="off"
      spellCheck={false}
      tabIndex={-1}
      rows={1}
      // Kept on-screen (bottom-left of the view) so the OS places the IME
      // candidate window there; invisible and click-through.
      className="absolute left-2 bottom-2 w-px h-px p-0 m-0 border-0 opacity-0 resize-none overflow-hidden pointer-events-none"
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onFocus={onFocus}
      onBlur={onBlur}
    />
  );
});
