import { useEffect, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';

export interface FlowStepNames {
  scripts: ReadonlyMap<string, string>;
  channels: ReadonlyMap<string, string>;
}

const EMPTY: FlowStepNames = { scripts: new Map(), channels: new Map() };

async function readNames(path: string, keys: string[]): Promise<Map<string, string>> {
  const res = await fetchWithAuth(path);
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  const body = (await res.json()) as Record<string, unknown>;
  for (const k of keys) {
    const list = body[k];
    if (Array.isArray(list)) {
      const out = new Map<string, string>();
      for (const row of list as Array<{ id?: unknown; name?: unknown }>) {
        if (typeof row?.id === 'string' && typeof row.name === 'string') out.set(row.id, row.name);
      }
      return out;
    }
  }
  throw new Error(`${path} returned an unexpected shape`);
}

/**
 * Script and notification-channel names for the ids a step list shows.
 * Lists are fetched only when a step actually references one; a failed fetch
 * leaves the map empty so the caller falls back to the id (display-only).
 */
export function useFlowStepNames(steps: ReadonlyArray<{ tool: string }>): FlowStepNames {
  const needScripts = steps.some((s) => s.tool === 'run_script_on_targets');
  const needChannels = steps.some((s) => s.tool === 'notify');
  const [names, setNames] = useState<FlowStepNames>(EMPTY);

  useEffect(() => {
    if (!needScripts && !needChannels) return;
    let cancelled = false;
    void Promise.allSettled([
      needScripts ? readNames('/scripts', ['data', 'scripts']) : Promise.resolve(new Map<string, string>()),
      needChannels ? readNames('/alerts/channels', ['data', 'channels']) : Promise.resolve(new Map<string, string>()),
    ]).then(([s, c]) => {
      if (cancelled) return;
      for (const r of [s, c]) {
        if (r.status === 'rejected') console.warn('[useFlowStepNames] showing ids; could not load names', r.reason);
      }
      setNames({
        scripts: s.status === 'fulfilled' ? s.value : EMPTY.scripts,
        channels: c.status === 'fulfilled' ? c.value : EMPTY.channels,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [needScripts, needChannels]);

  return names;
}
