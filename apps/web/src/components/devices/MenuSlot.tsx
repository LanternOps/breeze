import { useEffect, useRef, type ReactNode, type SyntheticEvent } from "react";

/**
 * Two things `ActionMenu` does not offer: a trigger that is busy, and word of
 * when the menu is open. While `busy` a press on the trigger opens nothing and
 * the trigger keeps focus; `onOpenChange` follows its `aria-expanded`.
 */
export function MenuSlot({ busy, onOpenChange, children }: {
  busy: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const report = useRef(onOpenChange);
  report.current = onOpenChange;

  useEffect(() => {
    const el = root.current;
    if (!el) return undefined;
    const observer = new MutationObserver(() => {
      report.current?.(el.querySelector('[aria-haspopup="menu"]')?.getAttribute("aria-expanded") === "true");
    });
    observer.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-expanded"] });
    return () => observer.disconnect();
  }, []);

  // React events bubble out of the menu's portal: only the trigger is in this element.
  const hold = (event: SyntheticEvent) => {
    if (!busy || !root.current?.contains(event.target as Node)) return;
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <div
      ref={root}
      aria-busy={busy || undefined}
      className={busy ? "opacity-60" : undefined}
      onClickCapture={hold}
      onKeyDownCapture={(event) => { if (event.key === "ArrowDown") hold(event); }}
    >
      {children}
    </div>
  );
}
