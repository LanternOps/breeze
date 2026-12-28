import { useCallback, useEffect, useRef, useState } from "react";
import { fetchWithAuth } from "../../stores/auth";

export type ConnectionIncident = {
  id: string;
  sourceKind: string;
  orgId: string | null;
  condition: string;
  severity: "permanent" | "transient";
  detail: string | null;
  displayName: string;
  fixHref: string;
  /** Set when the only remedy is outside Breeze (no repair page to link to). */
  remedy?: { kind: "reconnect" } | null;
  firstFailedAt: string;
  openedAt: string | null;
  lastObservedAt: string;
  resolvedAt: string | null;
  resolution: "recovered" | "retired" | null;
};

export type ConnectionIncidentList = { data: ConnectionIncident[]; truncated: boolean };

export type ConnectionHealthState =
  | { kind: "loading" }
  | { kind: "hidden" }
  | { kind: "error" }
  | { kind: "ready"; open: ConnectionIncidentList; recent: ConnectionIncidentList };

export type ConnectionHealth = {
  state: ConnectionHealthState;
  retry: () => void;
  /** Reads again behind what is shown: no spinner, and a failed read changes nothing. */
  refresh: () => void;
};

/** How often an open, visible page reads the incidents again. */
const REFRESH_MS = 60_000;

/** null = not an incident list; never read as "nothing is broken". */
const asList = (body: unknown): ConnectionIncidentList | null => {
  const b = (body ?? {}) as Partial<ConnectionIncidentList>;
  if (!Array.isArray(b.data)) return null;
  return { data: b.data, truncated: b.truncated === true };
};

async function loadConnectionHealth(): Promise<ConnectionHealthState> {
  try {
    const [openRes, recentRes] = await Promise.all([
      fetchWithAuth("/connection-health/incidents?status=open"),
      fetchWithAuth("/connection-health/incidents?status=recent"),
    ]);
    if (openRes?.status === 401 || openRes?.status === 403) {
      return { kind: "hidden" };
    }
    if (!openRes?.ok) return { kind: "error" };
    const open = asList(await openRes.json());
    if (!open) return { kind: "error" };
    // Recent is secondary: a failure there must not hide open incidents.
    const recent = (recentRes?.ok ? asList(await recentRes.json()) : null)
      ?? { data: [], truncated: false };
    return { kind: "ready", open, recent };
  } catch {
    return { kind: "error" };
  }
}

/**
 * Open + recently resolved connection-health incidents. The Integrations page
 * shares one copy between the health overview and the per-item
 * status badges in its navigation; `enabled: false` skips the fetch for a
 * caller that was handed the data instead. A repair is only seen by the
 * server's own check, so the list is read again while the page is open.
 */
export function useConnectionHealth(enabled = true): ConnectionHealth {
  const [state, setState] = useState<ConnectionHealthState>({ kind: "loading" });

  // Only the newest read may write; unmounting outdates them all.
  const seq = useRef(0);

  const read = useCallback(async (quiet: boolean) => {
    const mine = ++seq.current;
    const next = await loadConnectionHealth();
    if (mine !== seq.current) return;
    setState((prev) => (quiet && next.kind === "error" && prev.kind !== "loading" ? prev : next));
  }, []);

  const refresh = useCallback(() => {
    if (enabled) void read(true);
  }, [enabled, read]);

  useEffect(() => {
    if (!enabled) return;
    void read(false);
    const whenVisible = () => {
      if (document.visibilityState === "visible") void read(true);
    };
    const timer = setInterval(whenVisible, REFRESH_MS);
    window.addEventListener("focus", whenVisible);
    document.addEventListener("visibilitychange", whenVisible);
    return () => {
      seq.current += 1;
      clearInterval(timer);
      window.removeEventListener("focus", whenVisible);
      document.removeEventListener("visibilitychange", whenVisible);
    };
  }, [enabled, read]);

  const retry = useCallback(() => {
    setState({ kind: "loading" });
    void read(false);
  }, [read]);

  return { state, retry, refresh };
}
