import { useEffect, useLayoutEffect, useRef, type ReactNode, type SyntheticEvent } from "react";

const TRIGGER = '[aria-haspopup="menu"]';

/**
 * What `ActionMenu` does not offer: a trigger that cannot open now, and word of
 * when the menu is open. While `busy`, or for the `unavailable` reason, a press
 * on the trigger opens nothing; it stays the same button, keeps focus and says
 * that it is disabled (and why). `onOpenChange` follows its `aria-expanded`.
 */
export function MenuSlot({ busy, pending = false, unavailable, onOpenChange, children }: {
  busy: boolean;
  /** Something chosen here is still to start. The menu opens all the same. */
  pending?: boolean;
  /** Why the menu cannot open, and the id of an element that says so. */
  unavailable?: { reason: string; describedBy: string };
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const report = useRef(onOpenChange);
  report.current = onOpenChange;
  const held = busy || unavailable !== undefined;

  // `ActionMenu` sets none of these but the title, which is its label.
  useLayoutEffect(() => {
    const trigger = root.current?.querySelector(TRIGGER);
    if (!trigger) return;
    trigger.toggleAttribute("aria-disabled", held);
    if (held) trigger.setAttribute("aria-disabled", "true");
    trigger.toggleAttribute("aria-describedby", unavailable !== undefined);
    if (unavailable) trigger.setAttribute("aria-describedby", unavailable.describedBy);
    trigger.setAttribute("title", unavailable?.reason ?? trigger.getAttribute("aria-label") ?? "");
  });

  useEffect(() => {
    const el = root.current;
    if (!el) return undefined;
    const observer = new MutationObserver(() => {
      report.current?.(el.querySelector(TRIGGER)?.getAttribute("aria-expanded") === "true");
    });
    observer.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-expanded"] });
    return () => {
      observer.disconnect();
      // The menu goes with its trigger, e.g. when the screen is turned.
      report.current?.(false);
    };
  }, []);

  // React events bubble out of the menu's portal: only the trigger is in this
  // element. A menu that is open can still be closed.
  const hold = (event: SyntheticEvent) => {
    if (!held || !root.current?.contains(event.target as Node)) return;
    if (root.current.querySelector(TRIGGER)?.getAttribute("aria-expanded") === "true") return;
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <div
      ref={root}
      aria-busy={busy || pending || undefined}
      className={busy || pending ? "opacity-60" : undefined}
      onClickCapture={hold}
      onKeyDownCapture={(event) => { if (event.key === "ArrowDown") hold(event); }}
    >
      {children}
    </div>
  );
}
