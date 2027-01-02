const MODIFIERS = new Set(["Shift", "Control", "Alt", "AltGraph", "Meta", "CapsLock"]);

export interface NextStepWatch {
  /** Whether the person has pressed, typed or focused anything else since. */
  wentOn: () => boolean;
  stop: () => void;
}

/**
 * Starts in the handler of a press whose result comes later: something that
 * opens by itself then must not land on what the person turned to meanwhile.
 * `own` is the button that was pressed; more of the same press (a double click,
 * a focus that follows it) is no next step. Where the focus stands says nothing:
 * Safari does not focus a pressed button.
 */
export function watchForNextStep(own: Element | null): NextStepWatch {
  let gone = false;
  const note = (event: Event) => {
    if (event instanceof KeyboardEvent && MODIFIERS.has(event.key)) return;
    const onOwn = own !== null && event.target instanceof Node && own.contains(event.target);
    if (onOwn && !(event instanceof KeyboardEvent && event.key === "Escape")) return;
    // The rest of a double click, wherever it lands.
    if (event instanceof MouseEvent && event.detail > 1) return;
    gone = true;
  };
  const leave = () => { gone = true; };
  const events = ["mousedown", "click", "keydown", "focusin"] as const;
  // Capture: a handler may stop the event on its way.
  events.forEach((name) => document.addEventListener(name, note, true));
  window.addEventListener("blur", leave);
  return {
    wentOn: () => gone,
    stop: () => {
      events.forEach((name) => document.removeEventListener(name, note, true));
      window.removeEventListener("blur", leave);
    },
  };
}
