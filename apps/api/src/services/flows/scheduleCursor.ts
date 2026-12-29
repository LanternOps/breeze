/**
 * #13824 B2a — the schedule cursor of a flow (`flows.schedule_last_occurrence_key`):
 * the last occurrence the tick finished, per schedule trigger.
 *
 *  - a v1 flow has one schedule and stores the plain occurrence key, as it
 *    always did (`triggerId` null here);
 *  - a v2 flow stores a JSON object, trigger id → occurrence key, in the same
 *    text column, so one trigger's failed fan-out is retried without holding
 *    back, or re-firing, another trigger's occurrence.
 *
 * Enabling writes a fresh value (`initialScheduleCursor`), so the object never
 * holds a trigger of an earlier publication. A leaf module: no I/O.
 */

type CursorMap = Record<string, string>;

/** The stored v2 object; anything else (a v1 key, malformed text) is an empty one. */
function mapOf(stored: string | null): CursorMap {
  if (!stored) return {};
  try {
    const parsed: unknown = JSON.parse(stored);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
}

/** The last finished occurrence of one schedule trigger (`null`: the single trigger of a v1 flow). */
export function readScheduleCursor(stored: string | null, triggerId: string | null): string | null {
  if (triggerId === null) return stored;
  const map = mapOf(stored);
  return Object.hasOwn(map, triggerId) ? map[triggerId]! : null;
}

/** The value to store once `triggerId` finished `key`; every other trigger's key is kept. */
export function advanceScheduleCursor(stored: string | null, triggerId: string | null, key: string): string {
  return triggerId === null ? key : JSON.stringify({ ...mapOf(stored), [triggerId]: key });
}

/** The value a publication starts with: the occurrence each schedule is on now, so none of them fires a past one. */
export function initialScheduleCursor(current: ReadonlyArray<{ triggerId: string | null; key: string | null }>): string | null {
  let stored: string | null = null;
  for (const { triggerId, key } of current) {
    if (key !== null) stored = advanceScheduleCursor(stored, triggerId, key);
  }
  return stored;
}

/** Whether the flow already finished the occurrence `key`, through whichever trigger. */
export function scheduleCursorHolds(stored: string | null, key: string): boolean {
  return stored === key || Object.values(mapOf(stored)).includes(key);
}
