import { fetchWithAuth } from '../../stores/auth';

/** The reasons the API gives a hold (`HOLD_REASON_CODES` in @breeze/shared). */
export type HoldReason = 'removes_app' | 'fails_to_install' | 'manual';

/**
 * One row of `GET /patches/held-versions`. The four keys after `fixesCves` are sent only to a
 * caller with partner-wide access (a technician limited to some organizations gets none of them),
 * so they are optional here and the UI falls back to count-less wording.
 */
export interface HoldRow {
  id: string;
  provider: string;
  packageId: string;
  version: string;
  name: string | null;
  reasonCode: HoldReason;
  origin: 'auto' | 'manual';
  /** ISO timestamp, or null when the hold lasts until it is released. */
  expiresAt: string | null;
  fixesCves: string[];
  /** Set on an automatic hold that applies to this organization only; null when it applies to all. */
  limitedToOrg?: { id: string; name: string | null } | null;
  damagedDevices?: number;
  failedDevices?: number;
  note?: string | null;
  heldBy?: { id: string; name: string | null } | null;
}

/**
 * A Breeze advisory for a version in the caller's fleet (`origin: 'advisory'`). It is not a hold: it
 * has no id, holder, note or count, and the server sends a tenant nothing more than this (no
 * partner number, no failure class). Release it like a hold, by provider, package and version.
 */
export interface AdvisoryRow {
  provider: string;
  packageId: string;
  name: string | null;
  version: string;
  origin: 'advisory';
  severity: 'removes_app' | 'fails_to_install';
  expiresAt: string | null;
}

export type HeldVersion = HoldRow | AdvisoryRow;

/** The key a row is listed under: a hold's id, an advisory's provider, package and version. */
export const heldVersionKey = (row: HeldVersion): string =>
  row.origin === 'advisory' ? `advisory:${row.provider}:${row.packageId}:${row.version}` : row.id;

/** The held versions of the caller's partner. Throws on a failed read. */
export async function listHeldVersions(): Promise<HeldVersion[]> {
  const res = await fetchWithAuth('/patches/held-versions');
  if (!res.ok) {
    // With its status: a refusal is not a fault, and an ended session is neither.
    throw Object.assign(new Error(`held versions: ${res.status}`), { status: res.status, body: await res.json().catch(() => null) });
  }
  const body = (await res.json()) as { data?: HeldVersion[] };
  // A 200 with no list is a failed read, not "nothing is held": the install gate still blocks.
  if (!Array.isArray(body.data)) throw new Error('held versions: malformed response');
  return body.data;
}

export interface HoldTarget {
  provider: string;
  packageId: string;
  version: string;
}

/** Hold or release one version for every organization under the partner. Returns the raw response, for `runAction`. */
export const setVersionHold = (target: HoldTarget, state: 'held' | 'released', note?: string) =>
  fetchWithAuth('/patches/held-versions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: target.provider,
      packageId: target.packageId,
      version: target.version,
      state,
      ...(state === 'held' && note ? { note } : {}),
    }),
  });

/** One held version a refusal names. `origin` is absent from an API older than #14627. */
export interface HeldRefusalItem {
  packageId: string;
  version: string | null;
  reasonCode: HoldReason;
  origin?: HeldVersion['origin'];
  expiresAt: string | null;
}

/** An item of the 409 body of `POST /devices/:id/patches/install`. */
export interface HeldInstallRefusalItem extends HeldRefusalItem {
  patchId: string;
  /** Why this item is refused; only `held_version` can be confirmed. Absent from an API older than #14627. */
  reason?: 'held_version' | 'agent_too_old_for_held_package';
}

export type HeldInstallRefusal = {
  /** `held_version`: the tech may confirm and resend. `agent_too_old_for_held_package`: no override exists. */
  code: 'held_version' | 'agent_too_old_for_held_package';
  held: HeldInstallRefusalItem[];
};

/** Reads the refusal out of a 409 body, or null when the body is some other 409 (unapproved ids, per-user scope). */
export function parseHeldInstallRefusal(body: unknown): HeldInstallRefusal | null {
  if (!body || typeof body !== 'object') return null;
  const { code, held } = body as { code?: unknown; held?: unknown };
  if (code !== 'held_version' && code !== 'agent_too_old_for_held_package') return null;
  const items = Array.isArray(held)
    ? held.filter(
        (h): h is HeldInstallRefusalItem =>
          !!h && typeof h === 'object' && typeof (h as HeldInstallRefusalItem).patchId === 'string',
      )
    : [];
  return { code, held: items };
}

/**
 * The `confirmHeld` an install must carry to get past the refusal: one entry for each held
 * version the server named, and nothing it did not. (The route needs each entry to name a
 * patch in the request, and a version it holds for that patch.) An item the device's agent is too
 * old for is never in it: no confirmation lets that one through.
 */
export function confirmHeldFor(refusal: HeldInstallRefusal): Array<{ patchId: string; version: string }> {
  return refusal.held
    .filter((h): h is HeldInstallRefusalItem & { version: string } =>
      h.reason !== 'agent_too_old_for_held_package' && typeof h.version === 'string' && h.version.length > 0)
    .map((h) => ({ patchId: h.patchId, version: h.version }));
}

/** The items of the refused install that no confirmation lets through: the agent is too old to check their holds. */
export const agentTooOldItems = (refusal: HeldInstallRefusal): HeldInstallRefusalItem[] =>
  refusal.held.filter((h) => h.reason === 'agent_too_old_for_held_package');

/**
 * The held versions named by a 409 of `POST /devices/:id/software/update`, or null when the body is
 * some other refusal. Confirming needs every one of them, so an item with no version makes it null.
 */
export function parseHeldUpdateRefusal(body: unknown): Array<HeldRefusalItem & { version: string }> | null {
  if (!body || typeof body !== 'object') return null;
  const { code, held } = body as { code?: unknown; held?: unknown };
  if (code !== 'held_version' || !Array.isArray(held) || held.length === 0) return null;
  const named = held.every((h) => !!h && typeof h === 'object' && typeof h.version === 'string' && h.version.length > 0);
  return named ? (held as Array<HeldRefusalItem & { version: string }>) : null;
}
