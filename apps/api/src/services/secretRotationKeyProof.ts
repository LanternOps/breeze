import { listConfiguredSecretKeyIds } from './secretCrypto';
import { OWN_MFA_KEY_LABEL, V1_KEY_LABEL } from './secretRotationKeyIds';

/**
 * Proof that the general-key material in the rotation tool's environment is
 * the material that sealed the stored values. A sealed value is AES-GCM: it
 * opens only with the exact material it was sealed with, so one value under a
 * key id that opens proves this environment holds that key id's material, and
 * a key id that opens none of its values is not the material that sealed them.
 *
 * What it proves and what it cannot: the tool only ever writes under the
 * active key id. A value under any other key id was therefore sealed by the
 * application (or by a rotation run while that key id was active). A value
 * under the active key id was sealed by the application, or by an earlier
 * `--apply` of this tool, which itself refused to write unless the active key
 * id opened a stored value (or was told to go ahead without proof with
 * `--allow-unproven-active-key`). Opening a value proves which material sealed
 * it, not that the running API holds that material; the chain back to the API
 * is broken only by a run that went ahead without proof.
 *
 * Counts and key ids only: no key material, sealed value or opened value.
 */

export interface KeyProofEntry {
  /** Key id, or the v1 label for values that name no key id. */
  keyId: string;
  /** The active key id of this environment. */
  active: boolean;
  /** This environment holds material for the key id (keyring entry or the active key). */
  configured: boolean;
  /** Stored values under this key id that opened with this environment's material. */
  opened: number;
  /** Stored values under this key id that did not open. */
  notOpened: number;
}

export interface KeyProof {
  activeKeyId: string;
  entries: KeyProofEntry[];
  /** When set, at most this many values were opened per key id other than the active one
   * (apply's pre-check); every value under the active key id is always opened. */
  samplePerKey: number | null;
}

export class KeyProofTally {
  private readonly counts = new Map<string, { opened: number; notOpened: number }>();

  /**
   * @param samplePerKey cap on values opened per key id, or null to open every value.
   * @param activeKeyId the key id the tool writes under. It is never capped: one value under it
   *   that does not open must be seen wherever it sits, or a run could write beside values the
   *   API sealed with other material.
   */
  constructor(private readonly samplePerKey: number | null = null, private readonly activeKeyId: string | null = null) {}

  /** Whether another value under `keyLabel` still needs opening (the sample cap is not reached). */
  wants(keyLabel: string): boolean {
    if (keyLabel === OWN_MFA_KEY_LABEL) return false;
    if (this.samplePerKey === null || keyLabel === this.activeKeyId) return true;
    const c = this.counts.get(keyLabel);
    return !c || c.opened + c.notOpened < this.samplePerKey;
  }

  /** Records one general-key value. Values under the MFA column's own key are proved separately. */
  add(keyLabel: string, opened: boolean): void {
    if (!this.wants(keyLabel)) return;
    const c = this.counts.get(keyLabel) ?? { opened: 0, notOpened: 0 };
    if (opened) c.opened++;
    else c.notOpened++;
    this.counts.set(keyLabel, c);
  }

  result(activeKeyId: string): KeyProof {
    const configured = new Set(listConfiguredSecretKeyIds());
    const ids = new Set<string>([activeKeyId, ...configured, ...this.counts.keys()]);
    const entries = [...ids].map((keyId) => {
      const c = this.counts.get(keyId) ?? { opened: 0, notOpened: 0 };
      return {
        keyId,
        active: keyId === activeKeyId,
        // v1 values open with APP_ENCRYPTION_KEY or its legacy fallbacks, not a key id.
        configured: keyId === V1_KEY_LABEL ? true : configured.has(keyId),
        opened: c.opened,
        notOpened: c.notOpened,
      };
    });
    entries.sort((a, b) => Number(b.active) - Number(a.active) || a.keyId.localeCompare(b.keyId));
    return { activeKeyId, entries, samplePerKey: this.samplePerKey };
  }
}

export function activeKeyEntry(proof: KeyProof): KeyProofEntry {
  return proof.entries.find((e) => e.active) ?? { keyId: proof.activeKeyId, active: true, configured: true, opened: 0, notOpened: 0 };
}

/** Whether any value sealed with the general key is stored at all. */
export function anyGeneralKeyValue(proof: KeyProof): boolean {
  return proof.entries.some((e) => e.opened + e.notOpened > 0);
}

/**
 * Why the walker must not write anything in this run, or null to go ahead.
 * Checked before the first write; `allowUnproven` covers only the case where
 * nothing under the active key id exists to prove it against.
 */
export function activeKeyRefusal(proof: KeyProof, allowUnproven: boolean): string | null {
  const active = activeKeyEntry(proof);
  if (active.opened === 0 && active.notOpened > 0) {
    return `none of the ${active.notOpened} stored value(s) under the active key id ${active.keyId} open with this environment's `
      + 'material for it, so it is not the material the API uses; nothing was written. Set APP_ENCRYPTION_KEYRING (and '
      + 'APP_ENCRYPTION_KEY) to exactly the values the API uses and re-run';
  }
  if (active.opened > 0 && active.notOpened > 0 && !allowUnproven) {
    // A value that opens proves only which material sealed it. Some opening
    // and some not fits damaged values beside the API's, and equally values an
    // earlier run sealed with this environment's (other) material beside the
    // API's: only the digest comparison tells them apart.
    return `${active.opened} of ${active.opened + active.notOpened} stored value(s) under the active key id ${active.keyId} open `
      + `and ${active.notOpened} do not: either those are damaged or sealed with other material, or this environment's material `
      + 'is not the API\'s and the ones that open were sealed by an earlier run with it; nothing was written. Compare digests '
      + 'of APP_ENCRYPTION_KEY_ID, APP_ENCRYPTION_KEYRING and APP_ENCRYPTION_KEY with the running API '
      + '(docs/operations/SECRET_ROTATION.md), then re-run with --allow-unproven-active-key';
  }
  if (active.opened === 0 && !allowUnproven) {
    return `no stored value is under the active key id ${active.keyId} yet, so nothing proves this environment holds the `
      + 'material the API uses for it; nothing was written. Compare digests of APP_ENCRYPTION_KEY_ID, APP_ENCRYPTION_KEYRING '
      + 'and APP_ENCRYPTION_KEY between this shell and the running API (docs/operations/SECRET_ROTATION.md), then re-run '
      + 'with --allow-unproven-active-key';
  }
  return null;
}

/** Warning printed when a run goes ahead without proof of the active key id. */
export function unprovenActiveKeyWarning(proof: KeyProof): string | null {
  const active = activeKeyEntry(proof);
  if (active.opened > 0 && active.notOpened === 0) return null;
  const why = active.opened === 0
    ? `no stored value proves the active key id ${active.keyId}`
    : `stored values do not prove the active key id ${active.keyId} (${active.opened} open, ${active.notOpened} do not)`;
  return `[secret-rotation] ${why}: writing under this environment's material `
    + 'for it on the operator\'s digest comparison (--allow-unproven-active-key)';
}

function describeEntry(e: KeyProofEntry): string {
  if (!e.configured) return `${e.keyId}: ${e.opened + e.notOpened} stored value(s) named with it, and this environment holds no material for it`;
  if (e.opened + e.notOpened === 0) return `${e.keyId}: no stored value is named with it`;
  if (e.opened === 0) return `${e.keyId}: opens none of the ${e.notOpened} stored value(s) named with it`;
  return `${e.keyId}: opens ${e.opened} of ${e.opened + e.notOpened} stored value(s) named with it`
    + (e.notOpened > 0 ? ' (not proof: the rest are damaged or sealed with other material, or this material is not the one most values were sealed with)' : '');
}

/** Report lines: one per key id, the active one first. */
export function formatKeyProof(proof: KeyProof): string[] {
  const sampled = proof.samplePerKey !== null;
  const lines = [`Key proof (general key; ${sampled ? `every value under the active key id and up to ${proof.samplePerKey} per other key id opened` : 'every stored value opened'}):`];
  for (const e of proof.entries) lines.push(`  ${e.active ? 'active ' : ''}${describeEntry(e)}`);
  return lines;
}

/** The verify summary of which key ids were proved against stored values and which were not. */
export function keyProofSummary(proof: KeyProof): string {
  const proved = proof.entries.filter((e) => e.opened > 0).map((e) => `${e.keyId} (${e.opened} opened)`);
  const notProved = proof.entries.filter((e) => e.opened === 0).map((e) => `${e.keyId} (${
    !e.configured ? 'no material in this environment' : e.notOpened > 0 ? `none of ${e.notOpened} opened` : 'no stored value is named with it'
  })`);
  return `Key ids proved against stored values: ${proved.length > 0 ? proved.join(', ') : 'none'}; `
    + `not proved: ${notProved.length > 0 ? notProved.join(', ') : 'none'}.`;
}

/** The standing caveat printed with every verify result. */
export const KEY_PROOF_CAVEAT = 'A value that opens proves which material sealed it, not that the running API holds that material. '
  + 'If any --apply ran with --allow-unproven-active-key, compare digests with the running API before removing an old key '
  + '(docs/operations/SECRET_ROTATION.md).';
