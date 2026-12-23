import { useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { deviceLabelWithHostname } from '../../lib/deviceDisplayLabel';
import { nextDeviceRead } from '../devices/deviceRecordRead';

/** Ids travel in the address, so one request holds a limited number of them. */
const IDS_PER_REQUEST = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DeviceFacts {
  /** The display name with the hostname beside it, else the hostname. */
  name: string | null;
  /** `devices.status`, as it was when the names were read. */
  status: string | null;
  /** The request answered and left the device out: it was removed, or is not this person's to see. */
  left?: true;
  /** The number of the request (`nextDeviceRead`), to compare with the device's own read. */
  asked: number;
}

async function readFacts(ids: string[], orgId: string | null): Promise<Map<string, DeviceFacts>> {
  const facts = new Map<string, DeviceFacts>();
  const asked = nextDeviceRead();
  const response = await fetchWithAuth(`/devices/options?limit=1&includeIds=${ids.join(',')}`, {
    orgIdOverride: orgId,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const rows: unknown = (await response.json())?.data;
  if (!Array.isArray(rows)) throw new Error('unexpected answer');
  for (const row of rows as Array<{ id: string; hostname?: string | null; displayName?: string | null; status?: string | null }>) {
    facts.set(row.id, { name: deviceLabelWithHostname(row.displayName, row.hostname) || null, status: row.status ?? null, asked });
  }
  for (const id of ids) if (!facts.has(id)) facts.set(id, { name: null, status: null, left: true, asked });
  return facts;
}

/**
 * The names and states of devices an incident answer knows only by id. An id is asked for
 * once, and again with the next read when its lookup failed. `undefined`: not
 * answered yet. `null`: the lookup failed. A device that it left out has `left`,
 * and keeps the name it had.
 *
 * `orgId`: the organization that holds the devices, whichever one is selected;
 * `null` asks in every organization the caller can see.
 * `read`: a value that changes with each read of the list (the answer itself).
 * `everyRead`: the states matter too, so every read of the list asks again.
 */
export function useDeviceFacts(
  ids: readonly string[],
  orgId: string | null,
  read?: unknown,
  everyRead = false,
): (id: string) => DeviceFacts | null | undefined {
  const [facts, setFacts] = useState<ReadonlyMap<string, DeviceFacts | null>>(new Map());
  const askedRef = useRef(new Set<string>());
  const key = [...new Set(ids)].join(',');
  // The read that each id was last asked with: an answer to an older one is dropped.
  const turnRef = useRef({ read, turn: 0 });

  useEffect(() => {
    if (everyRead && turnRef.current.read !== read) {
      turnRef.current = { read, turn: turnRef.current.turn + 1 };
      askedRef.current = new Set();
    }
    const { turn } = turnRef.current;
    const fresh = key.split(',').filter((id) => id && !askedRef.current.has(id));
    if (fresh.length === 0) return;
    fresh.forEach((id) => askedRef.current.add(id));
    const settle = (batch: string[], found: ReadonlyMap<string, DeviceFacts>) =>
      setFacts((current) => {
        if (turn !== turnRef.current.turn) return current;
        const next = new Map(current);
        batch.forEach((id) => {
          const answer = found.get(id) ?? null;
          next.set(id, answer?.left ? { ...answer, name: current.get(id)?.name ?? null } : answer);
        });
        return next;
      });
    // The endpoint refuses a whole request for one malformed id.
    const malformed = fresh.filter((id) => !UUID.test(id));
    if (malformed.length > 0) settle(malformed, new Map());
    const known = fresh.filter((id) => UUID.test(id));
    for (let i = 0; i < known.length; i += IDS_PER_REQUEST) {
      const batch = known.slice(i, i + IDS_PER_REQUEST);
      void readFacts(batch, orgId).then(
        (found) => settle(batch, found),
        (err: unknown) => {
          console.warn('[useDeviceNames] device names could not be read:', err);
          if (turn !== turnRef.current.turn) return;
          batch.forEach((id) => askedRef.current.delete(id));
          // What an earlier read brought stays on screen.
          setFacts((current) => new Map([...batch.map((id) => [id, null] as const), ...current]));
        },
      );
    }
  }, [key, orgId, read, everyRead]);

  return (id) => facts.get(id);
}

/** Only the names: `undefined` while they load, `null` when there is none to be had. */
export function useDeviceNames(ids: readonly string[], orgId: string | null, read?: unknown): (id: string) => string | null | undefined {
  const factsOf = useDeviceFacts(ids, orgId, read);
  return (id) => {
    const facts = factsOf(id);
    return facts && facts.name;
  };
}
