import { useLayoutEffect, useRef, type RefObject } from 'react';

/** How close to the end still counts as "at the bottom", in CSS pixels. */
const NEAR_BOTTOM_PX = 24;

const atBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX;

/**
 * New messages in the thread (#13240 W08): the log follows them only when the
 * person was already at the bottom; someone reading further up stays where
 * they are. Returns the log's ref and its scroll handler.
 */
export function useFollowScroll(count: number): { ref: RefObject<HTMLDivElement | null>; onScroll: () => void } {
  const ref = useRef<HTMLDivElement | null>(null);
  const wasAtBottom = useRef(false);
  const lastCount = useRef(count);

  useLayoutEffect(() => {
    const el = ref.current;
    const grew = count > lastCount.current && lastCount.current > 0;
    lastCount.current = count;
    if (!el) return;
    if (grew && wasAtBottom.current) el.scrollTop = el.scrollHeight;
    wasAtBottom.current = atBottom(el);
  });

  const onScroll = () => {
    if (ref.current) wasAtBottom.current = atBottom(ref.current);
  };
  return { ref, onScroll };
}
