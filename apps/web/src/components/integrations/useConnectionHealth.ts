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
/** A return to the page fires two events, and a read this young is new enough. */
const FRESH_MS = 10_000;

/** null = not an incident list; never read as "nothing is broken". */
const asList = (body: unknown): ConnectionIncidentList | null => {
  const b = (body ?? {}) as Partial<ConnectionIncidentList>;
  if (!Array.isArray(b.data)) return null;
  return { data: b.data, truncated: b.truncated === true };
};

/** `recent: null` = that part could not be read. */
type LoadedHealth =
  | Exclude<ConnectionHealthState, { kind: "ready" }>
  | { kind: "ready"; open: ConnectionIncidentList; recent: ConnectionIncidentList | null };

async function loadConnectionHealth(): Promise<LoadedHealth> {
  try {
    const [openRes, recentRes] = await Promise.all([
      fetchWithAuth("/connection-health/incidents?status=open"),
      fetchWithAuth("/connection-health/incidents?status=recent").catch(() => null),
    ]);
    if (openRes?.status === 401 || openRes?.status === 403) {
      return { kind: "hidden" };
    }
    if (!openRes?.ok) return { kind: "error" };
    const open = asList(await openRes.json());
    if (!open) return { kind: "error" };
    // Recent is secondary: a failure there must not hide open incidents.
    const recent = recentRes?.ok ? asList(await recentRes.json().catch(() => null)) : null;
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
  const readAt = useRef(0);

  const read = useCallback(async (quiet: boolean) => {
    const mine = ++seq.current;
    readAt.current = Date.now();
    const next = await loadConnectionHealth();
    if (mine !== seq.current) return;
    if (next.kind === "error") readAt.current = 0; // the next return tries again
    setState((prev) => {
      if (next.kind === "error") return quiet && prev.kind !== "loading" ? prev : next;
      if (next.kind !== "ready") return next;
      const recent = next.recent ?? (prev.kind === "ready" ? prev.recent : { data: [], truncated: false });
      return { ...next, recent };
    });
  }, []);

  const refresh = useCallback(() => {
    if (enabled) void read(true);
  }, [enabled, read]);

  useEffect(() => {
    if (!enabled) return;
    void read(false);
    const whenVisible = () => {
      if (document.visibilityState !== "visible" || Date.now() - readAt.current < FRESH_MS) return;
      void read(true);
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
