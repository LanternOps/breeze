import { useEffect, useRef } from "react";

/**
 * Calls `read` every `intervalMs`, or never with null. Nothing is read while the
 * browser tab is hidden; what was missed meanwhile is read once when it is back.
 */
export function useDeploymentPolling(intervalMs: number | null, read: () => void): void {
  const missed = useRef(false);
  useEffect(() => {
    missed.current = false;
    if (intervalMs === null) return;
    const tick = () => {
      if (document.hidden) missed.current = true;
      else read();
    };
    const onVisibility = () => {
      if (document.hidden || !missed.current) return;
      missed.current = false;
      read();
    };
    const timer = setInterval(tick, intervalMs);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs, read]);
}
