import { sql } from 'drizzle-orm';
import type { HoldReasonCode, PatchProvider } from '@breeze/shared';
import { db } from '../../db';
import { providerKeyString, type ProviderKey } from '../patchOutcomes/providerKey';

/**
 * The one reader of held versions (#14129, plan W3a, contracts C6 and C7).
 *
 * Every enforcement point (the eligibility gate, every creator of an install command, the delivery
 * re-check) asks this module, which is a thin call to the SQL function `breeze_patch_held_versions`
 * (migration 2027-02-23-100300-patch-version-holds.sql). The function is SECURITY DEFINER: it
 * answers only a caller with access to the org (or system scope) and then reads the org's partner's
 * holds, so the agent's org context at delivery can read them too.
 *
 * A version matches a hold exactly after trimming, case-insensitively. Identity is per device: the
 * version a caller asks about must be the one THIS device was offered
 * (`device_patches.available_version`), never one read from the shared `patches` row.
 */

export type HeldVersionOrigin = 'partner_auto' | 'partner_manual' | 'advisory';

export type HeldVersion = {
  provider: PatchProvider;
  packageId: string;
  version: string;
  origin: HeldVersionOrigin;
  reasonCode: HoldReasonCode;
  expiresAt: Date | null;
};

/** Key = `providerKeyString(key)`. A package with no held version has no entry. */
export type HeldVersionIndex = Map<string, HeldVersion[]>;

/** Anything that can run a raw statement: `db`, a transaction, or the claim's own reader. */
export type HeldVersionsExecutor = Pick<typeof db, 'execute'>;

type HeldRow = {
  package_id: string;
  version: string;
  origin: string;
  reason_code: string;
  expires_at: Date | string | null;
};

function toOrigin(origin: string): HeldVersionOrigin {
  if (origin === 'auto') return 'partner_auto';
  if (origin === 'manual') return 'partner_manual';
  // W4a's advisory branch; anything unknown is treated as the strictest kind, never dropped.
  return 'advisory';
}

function toDate(value: Date | string | null): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value);
}

/** Normalises a version for comparison: trimmed, lower-cased. */
export function normalizeHeldVersion(version: string): string {
  return version.trim().toLowerCase();
}

/**
 * Held versions of `keys` for `orgId`'s partner. `includeAutomatic` (default true) also returns
 * automatic holds; manual holds are always returned. Runs on `executor` (default `db`, the ambient
 * request or worker context). A resolver error throws: every caller fails closed on it.
 */
export async function loadHeldVersions(
  orgId: string,
  keys: readonly ProviderKey[],
  opts: { includeAutomatic?: boolean; executor?: HeldVersionsExecutor } = {},
): Promise<HeldVersionIndex> {
  const index: HeldVersionIndex = new Map();
  if (keys.length === 0) return index;

  const byProvider = new Map<PatchProvider, Set<string>>();
  for (const key of keys) {
    let ids = byProvider.get(key.provider);
    if (!ids) {
      ids = new Set();
      byProvider.set(key.provider, ids);
    }
    ids.add(key.packageId.toLowerCase());
  }

  const includeAutomatic = opts.includeAutomatic ?? true;
  const executor = opts.executor ?? db;
  for (const [provider, ids] of byProvider) {
    const packageIds = [...ids];
    const result = await executor.execute(sql`
      SELECT package_id, version, origin, reason_code, expires_at
      FROM public.breeze_patch_held_versions(
        ${orgId}::uuid,
        ${provider}::text,
        ARRAY[${sql.join(packageIds.map((id) => sql`${id}`), sql`, `)}]::text[],
        ${includeAutomatic}::boolean
      )
    `);
    for (const row of result as unknown as HeldRow[]) {
      const held: HeldVersion = {
        provider,
        packageId: row.package_id,
        version: row.version,
        origin: toOrigin(row.origin),
        reasonCode: row.reason_code as HoldReasonCode,
        expiresAt: toDate(row.expires_at),
      };
      const mapKey = providerKeyString({ provider, packageId: row.package_id });
      const list = index.get(mapKey);
      if (list) list.push(held);
      else index.set(mapKey, [held]);
    }
  }
  return index;
}

/** Every held version of one package (empty when none). */
export function heldVersionsOf(index: HeldVersionIndex, key: ProviderKey): HeldVersion[] {
  return index.get(providerKeyString(key)) ?? [];
}

/** The hold on exactly `version` of `key`, or null. A null or blank version is never "held" here. */
export function findHeld(index: HeldVersionIndex, key: ProviderKey, version: string | null): HeldVersion | null {
  if (version === null) return null;
  const wanted = normalizeHeldVersion(version);
  if (wanted === '') return null;
  return heldVersionsOf(index, key).find((h) => normalizeHeldVersion(h.version) === wanted) ?? null;
}
