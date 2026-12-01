import { useEffect, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllScripts } from '../../lib/scriptsFetch';

export interface FlowStepNames {
  scripts: ReadonlyMap<string, string>;
  channels: ReadonlyMap<string, string>;
}

const EMPTY: FlowStepNames = { scripts: new Map(), channels: new Map() };

const PAGE_SIZE = 100; // the API's maximum
const MAX_PAGES = 20;

/** Reads every page (the list routes default to 50 rows), so an older item still resolves to its name. */
async function readNames(path: string, keys: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await fetchWithAuth(`${path}?limit=${PAGE_SIZE}&page=${page}`);
    if (!res.ok) throw new FlowNameListError(path, res.status);
    const body = (await res.json()) as Record<string, unknown>;
    const key = keys.find((k) => Array.isArray(body[k]));
    if (!key) throw new Error(`${path} returned an unexpected shape`);
    const rows = body[key] as Array<{ id?: unknown; name?: unknown }>;
    for (const row of rows) {
      if (typeof row?.id === 'string' && typeof row.name === 'string') out.set(row.id, row.name);
    }
    const total = (body.pagination as { total?: unknown } | undefined)?.total;
    if (rows.length === 0 || typeof total !== 'number' || page * PAGE_SIZE >= total) return out;
  }
  console.warn(`[useFlowStepNames] ${path} has more than ${MAX_PAGES * PAGE_SIZE} rows; the rest show ids`);
  return out;
}

/** Includes built-in (system) scripts, so a flow step that runs one shows its name. */
async function readScriptNames(): Promise<Map<string, string>> {
  try {
    const { data } = await fetchAllScripts<{ id?: unknown; name?: unknown }>({ includeSystem: true });
    return new Map(data.flatMap((r) => (typeof r.id === 'string' && typeof r.name === 'string' ? [[r.id, r.name] as const] : [])));
  } catch (err) {
    throw typeof (err as Response)?.status === 'number' ? new FlowNameListError('/scripts', (err as Response).status) : err;
  }
}

class FlowNameListError extends Error {
  constructor(path: string, readonly status: number) {
    super(`${path} answered ${status}`);
  }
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
      needScripts ? readScriptNames() : Promise.resolve(new Map<string, string>()),
      needChannels ? readNames('/alerts/channels', ['data', 'channels']) : Promise.resolve(new Map<string, string>()),
    ]).then(([s, c]) => {
      if (cancelled) return;
      for (const r of [s, c]) {
        // 401/403 is an expected state for a viewer without read access to the list: ids are the intended fallback.
        const denied = r.status === 'rejected' && r.reason instanceof FlowNameListError && (r.reason.status === 401 || r.reason.status === 403);
        if (r.status === 'rejected' && !denied) console.warn('[useFlowStepNames] showing ids; could not load names', r.reason);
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
