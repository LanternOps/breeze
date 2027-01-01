import { useEffect, useRef } from "react";

/**
 * Calls `read` every `intervalMs`, or never with null. Nothing is read while the
 * browser tab is hidden; what was missed meanwhile is read once when it is back,
 * also when the interval changed while nobody looked. `read` says whether it began.
 */
export function useDeploymentPolling(intervalMs: number | null, read: () => boolean): void {
  const missed = useRef(false);
  useEffect(() => {
    if (intervalMs === null) {
      missed.current = false;
      return;
    }
    const tick = () => {
      if (document.hidden) missed.current = true;
      else missed.current = !read();
    };
    const onVisibility = () => {
      if (document.hidden || !missed.current) return;
      missed.current = !read();
    };
    const timer = setInterval(tick, intervalMs);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs, read]);
}
