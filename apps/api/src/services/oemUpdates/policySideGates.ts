/**
 * Whether a stored `device_oem_policy_side` row can be used: the fingerprint of
 * everything outside the database that can change a device's policy side, and
 * the trust test over a row. No database access, so the readers of the fleet
 * state (`fleetStateSql.ts`) import it without the store.
 */
import { createHash } from 'node:crypto';
import { and, eq, gt, isNull, or, type SQL } from 'drizzle-orm';
import { OEM_CATEGORIES, OEM_LANES } from '@breeze/shared';
import { deviceOemPolicySide } from '../../db/schema';
import { laneDisabledByKillSwitch, oemUpdatesFlagOn } from './flags';
import { getLaneManifest, SHIPPED_OEM_LANES } from './toolManifest';
import { vendorCanaryFingerprint } from '../vendorCanary';

/**
 * Bump when `computeOemPolicySideRow` changes what it stores for the same inputs: it is
 * part of the fingerprint, so every row computed by older code reads as pending.
 */
const OEM_POLICY_SIDE_VERSION = 1;

function csv(name: string): string[] {
  return (process.env[name] ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean)
    .sort();
}

let fingerprintMemo: { key: string; value: string } | null = null;

/**
 * Everything outside the database that can change a device's policy side, hashed:
 * the master flag, the partner allowlist, the kill switches, the lab override, the
 * manifest's gates and shipped lanes, and the vendor canary (`vendorCanary.ts`).
 * The canonical form is rebuilt on each call (it is small); the hash is recomputed only when that form changes.
 */
export function oemGatesFingerprint(): string {
  const canonical = JSON.stringify({
    version: OEM_POLICY_SIDE_VERSION,
    flag: oemUpdatesFlagOn(),
    allowlist: csv('BREEZE_OEM_UPDATES_PARTNER_ALLOWLIST'),
    killed: OEM_LANES.filter((lane) => laneDisabledByKillSwitch(lane)),
    // isLabDevice is inert in production, so the list is too.
    lab: process.env.NODE_ENV === 'production' ? [] : csv('BREEZE_OEM_UPDATES_LAB_DEVICE_IDS'),
    shipped: [...SHIPPED_OEM_LANES],
    // Partner list, kill switch and stage table (#11065 observe-first): a stage
    // change or a canary env change refreshes every device, as the allowlist does.
    canary: vendorCanaryFingerprint(),
    manifest: OEM_LANES.map((lane) => {
      const manifest = getLaneManifest(lane);
      return [lane, manifest.laneGate, OEM_CATEGORIES.map((category) => manifest.categoryGates[category]), [...manifest.codeBlocks].sort()];
    }),
  });
  if (fingerprintMemo?.key !== canonical) {
    fingerprintMemo = { key: canonical, value: createHash('sha256').update(canonical).digest('hex') };
  }
  return fingerprintMemo.value;
}

/** A stored row the fleet view may use at `now`: computed under these gates, and not past its rollover. */
export function oemPolicySideTrustedCondition(now: Date, fingerprint: string): SQL {
  return and(
    eq(deviceOemPolicySide.gatesFingerprint, fingerprint),
    or(isNull(deviceOemPolicySide.refreshAfter), gt(deviceOemPolicySide.refreshAfter, now)),
  )!;
}
