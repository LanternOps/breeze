import { useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';

/** Ids travel in the address, so one request holds a limited number of them. */
const IDS_PER_REQUEST = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readNames(ids: string[], orgId: string | null): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const response = await fetchWithAuth(`/devices/options?limit=1&includeIds=${ids.join(',')}`, {
    orgIdOverride: orgId,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const rows: unknown = (await response.json())?.data;
  if (!Array.isArray(rows)) throw new Error('unexpected answer');
  for (const row of rows as Array<{ id: string; hostname?: string | null; displayName?: string | null }>) {
    const name = deviceDisplayLabel(row.displayName, row.hostname);
    if (name) names.set(row.id, name);
  }
  return names;
}

/**
 * The names of devices an incident answer knows only by id. An id is asked for
 * once, and again with the next read when its lookup failed. `undefined`: not
 * answered yet. `null`: no name to be had (the lookup failed, or it left the
 * device out).
 *
 * `orgId`: the organization that holds the devices, whichever one is selected;
 * `null` asks in every organization the caller can see.
 * `read`: a value that changes with each read of the list (the answer itself).
 */
export function useDeviceNames(
  ids: readonly string[],
  orgId: string | null,
  read?: unknown,
): (id: string) => string | null | undefined {
  const [names, setNames] = useState<ReadonlyMap<string, string | null>>(new Map());
  const askedRef = useRef(new Set<string>());
  const key = [...new Set(ids)].join(',');

  useEffect(() => {
    const fresh = key.split(',').filter((id) => id && !askedRef.current.has(id));
    if (fresh.length === 0) return;
    fresh.forEach((id) => askedRef.current.add(id));
    const settle = (batch: string[], found: ReadonlyMap<string, string>) =>
      setNames((current) => {
        const next = new Map(current);
        batch.forEach((id) => next.set(id, found.get(id) ?? null));
        return next;
      });
    // The endpoint refuses a whole request for one malformed id.
    const malformed = fresh.filter((id) => !UUID.test(id));
    if (malformed.length > 0) settle(malformed, new Map());
    const known = fresh.filter((id) => UUID.test(id));
    for (let i = 0; i < known.length; i += IDS_PER_REQUEST) {
      const batch = known.slice(i, i + IDS_PER_REQUEST);
      void readNames(batch, orgId).then(
        (found) => settle(batch, found),
        (err: unknown) => {
          console.warn('[useDeviceNames] device names could not be read:', err);
          batch.forEach((id) => askedRef.current.delete(id));
          settle(batch, new Map());
        },
      );
    }
  }, [key, orgId, read]);

  return (id) => names.get(id);
}
