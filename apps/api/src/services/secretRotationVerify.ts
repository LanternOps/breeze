import { sql } from 'drizzle-orm';
import { db, withDbTransaction, withSystemDbAccessContext } from '../db';
import {
  countPlaintextSecretValues,
  describeRowError,
  encryptedColumnRegistry,
  MAX_LISTED_ROW_IDS,
  openSealedLeaves,
  fetchBatch,
  locationState,
  missingColumnLine,
  rowsFromResult,
  type EncryptedColumnSpec,
  type SecretReencryptionExecutor,
} from './encryptedColumnRegistry';
import { decryptForColumn, getActiveSecretEncryptionKeyId, getEncryptedSecretKeyId } from './secretCrypto';
import { isOutstandingKeyId, OWN_MFA_KEY_LABEL, sealedKeyIds } from './secretRotationKeyIds';
import {
  activeKeyEntry,
  anyGeneralKeyValue,
  formatKeyProof,
  KEY_PROOF_CAVEAT,
  keyProofSummary,
  KeyProofTally,
  type KeyProof,
} from './secretRotationKeyProof';
import {
  transientCompletionLine,
  transientHoldersIncomplete,
  transientOldKeyItems,
  type TransientHolderReport,
} from './secretRotationTransientHolders';

export { sealedKeyIds } from './secretRotationKeyIds';

/**
 * Completion check for a key rotation: the re-encryption dry run reporting
 * nothing left to change is not proof that the old key can go. This pass
 * counts, for every registered location, the rows under each key id found in
 * the stored values, opens every sealed value the way the rotation walker does
 * (same binding; own-key values with the column's own key), and succeeds only
 * when no row names a key id other than the active one, every value opens, no
 * registered secret field holds a value that was never sealed, and the agent
 * update manifest signing key opens with the active key. Counts and
 * key ids only: nothing sealed, opened or any error text is returned or logged.
 */

const MANIFEST_TABLE = 'manifest_signing_keys';
const MANIFEST_COLUMN = 'private_key_enc';
const MANIFEST_LOCATION = `${MANIFEST_TABLE}.${MANIFEST_COLUMN}`;

export interface KeyIdRowCount {
  location: string;
  keyId: string;
  rows: number;
}

export interface ManifestSigningKeyCheck {
  /** Rows with status 'active' (at most one by constraint). */
  activeRows: number;
  /** Of those, rows sealed under the active key id that open with the active key. */
  openedWithActiveKey: number;
  ok: boolean;
}

export interface VerifyRegisteredSecretsResult {
  activeKeyId: string;
  manifestSigningKey: ManifestSigningKeyCheck;
  /** Count-only table, signing key location first. */
  table: KeyIdRowCount[];
  /** Rows holding any value under a key id other than the active one. */
  outstandingRows: number;
  /**
   * Per location, rows holding a sealed value that did not open. Count only;
   * own-key columns also list the row ids (user ids), at most MAX_LISTED_ROW_IDS.
   */
  unopenable: Array<{ location: string; rows: number; ids?: string[] }>;
  /**
   * Per location, rows holding a secret in plain text (a value the
   * re-encryption apply would seal for the first time). Count only.
   */
  plaintext: Array<{ location: string; rows: number }>;
  /** Own-key rows the operator named with acceptUnopenableMfaUserIds; not counted as unopenable. */
  acceptedUnopenable: Array<{ location: string; ids: string[] }>;
  /** Own-key columns where values under the own key exist and none open: the key is wrong. */
  ownKeyNoneOpen: Array<{ location: string; values: number }>;
  skippedMissingTables: string[];
  /** Registered `table.column` locations whose table exists but whose column does not. */
  skippedMissingColumns: string[];
  errors: Array<{ location: string; error: string }>;
  /** Per key id, how many stored general-key values opened with this environment's material (every value). */
  keyProof: KeyProof;
  ok: boolean;
}

/**
 * Whether the active key id is proved against stored values: at least one
 * value under it opens. When nothing at all is sealed with the general key,
 * no stored value depends on any key, so there is nothing to prove.
 */
export function activeKeyProved(proof: KeyProof): boolean {
  return activeKeyEntry(proof).opened > 0 || !anyGeneralKeyValue(proof);
}

export interface VerifyRegisteredSecretsOptions {
  registry?: EncryptedColumnSpec[];
  executor?: SecretReencryptionExecutor;
  batchSize?: number;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
  /**
   * User ids whose MFA value is known not to open (the operator reset their
   * second factor, or chose to): verify passes with those rows named as
   * accepted. Honoured only while the MFA key is proved, i.e. some value
   * under it opens.
   */
  acceptUnopenableMfaUserIds?: readonly string[];
}

async function checkManifestSigningKey(
  executor: SecretReencryptionExecutor,
  activeKeyId: string,
): Promise<ManifestSigningKeyCheck> {
  if ((await locationState(executor, { table: MANIFEST_TABLE, column: MANIFEST_COLUMN })) !== 'present') {
    return { activeRows: 0, openedWithActiveKey: 0, ok: true };
  }
  const rows = rowsFromResult(await executor.execute(sql`
    SELECT ${sql.identifier('id')}::text AS id, ${sql.identifier('status')}::text AS status, ${sql.identifier(MANIFEST_COLUMN)} AS value
    FROM ${sql.identifier(MANIFEST_TABLE)}
    WHERE ${sql.identifier('status')} = 'active'
  `));
  let opened = 0;
  for (const row of rows) {
    const value = row.value;
    if (typeof value !== 'string') continue;
    try {
      if (getEncryptedSecretKeyId(value) !== activeKeyId) continue;
      if (decryptForColumn(MANIFEST_TABLE, MANIFEST_COLUMN, value)) opened++;
    } catch {
      // Unreadable under the active key: counted as not opened. The error text
      // is not kept; it can describe the value.
    }
  }
  return { activeRows: rows.length, openedWithActiveKey: opened, ok: opened === rows.length };
}

function signingKeyFirst(a: string, b: string): number {
  return Number(b === MANIFEST_LOCATION) - Number(a === MANIFEST_LOCATION);
}

function sortSigningKeyFirst<T extends { location: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => signingKeyFirst(a.location, b.location));
}

export async function verifyRegisteredSecrets(
  options: VerifyRegisteredSecretsOptions = {},
): Promise<VerifyRegisteredSecretsResult> {
  const activeKeyId = getActiveSecretEncryptionKeyId();
  if (!activeKeyId) {
    throw new Error('APP_ENCRYPTION_KEY_ID is required before verifying registered secret re-encryption');
  }
  const executor = options.executor ?? db;
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 250, 1000));
  const logger = options.logger ?? console;
  const registry = options.registry ?? encryptedColumnRegistry;

  // A caller's own executor is used as given; the scan's own system
  // transaction gets a savepoint per location.
  const isolate = <T>(fn: () => Promise<T>): Promise<T> => (options.executor ? fn() : withDbTransaction(fn));

  const run = async (): Promise<VerifyRegisteredSecretsResult> => {
    const manifestSigningKey = await checkManifestSigningKey(executor, activeKeyId);
    const counts = new Map<string, Map<string, number>>();
    const skippedMissingTables: string[] = [];
    const skippedMissingColumns: string[] = [];
    const errors: VerifyRegisteredSecretsResult['errors'] = [];
    const unopenable: VerifyRegisteredSecretsResult['unopenable'] = [];
    const plaintext: VerifyRegisteredSecretsResult['plaintext'] = [];
    const tally = new KeyProofTally(null);
    const acceptedUnopenable: VerifyRegisteredSecretsResult['acceptedUnopenable'] = [];
    const ownKeyNoneOpen: VerifyRegisteredSecretsResult['ownKeyNoneOpen'] = [];
    const acceptIds = new Set(options.acceptUnopenableMfaUserIds ?? []);
    let outstandingRows = 0;

    for (const spec of registry) {
      const location = `${spec.table}.${spec.column}`;
      try {
        // Each location in its own savepoint, with the catch outside it: a
        // failed read (a timeout, a refused table) then ends there instead of
        // leaving the scan's transaction aborted for every later location.
        await isolate(async () => {
          const state = await locationState(executor, spec);
          if (state === 'missing-table') {
            skippedMissingTables.push(spec.table);
            return;
          }
          if (state === 'missing-column') {
            skippedMissingColumns.push(location);
            logger.warn(missingColumnLine(spec));
            return;
          }
          const perKey = counts.get(location) ?? new Map<string, number>();
          counts.set(location, perKey);
          let unopenableRows = 0;
          let plaintextRows = 0;
          const unopenableIds: string[] = [];
          // Own-key columns: rows whose only failures are own-key values, and the own-key proof.
          const ownOnlyFailedIds: string[] = [];
          let ownOpened = 0;
          let ownValues = 0;
          let lastId = '00000000-0000-0000-0000-000000000000';
          while (true) {
            const rows = await fetchBatch(executor, spec, lastId, batchSize);
            if (rows.length === 0) break;
            for (const row of rows) {
              lastId = row.id;
              const labels = sealedKeyIds(row.value);
              for (const label of labels) perKey.set(label, (perKey.get(label) ?? 0) + 1);
              if (labels.some((label) => isOutstandingKeyId(label, activeKeyId, Boolean(spec.ownKey)))) outstandingRows++;
              if (countPlaintextSecretValues(spec, row.value) > 0) plaintextRows++;
              let failed: number;
              let ownOnly = false;
              try {
                const leaves = openSealedLeaves(spec, row.value, row.id);
                for (const leaf of leaves) tally.add(leaf.keyLabel, leaf.opened);
                const failedLeaves = leaves.filter((leaf) => !leaf.opened);
                failed = failedLeaves.length;
                if (spec.ownKey) {
                  for (const leaf of leaves) {
                    if (leaf.keyLabel !== OWN_MFA_KEY_LABEL) continue;
                    ownValues++;
                    if (leaf.opened) ownOpened++;
                  }
                  ownOnly = failed > 0 && failedLeaves.every((leaf) => leaf.keyLabel === OWN_MFA_KEY_LABEL);
                }
              } catch {
                failed = 1;
              }
              if (failed > 0) {
                unopenableRows++;
                if (spec.ownKey && unopenableIds.length < MAX_LISTED_ROW_IDS) unopenableIds.push(row.id);
                if (ownOnly) ownOnlyFailedIds.push(row.id);
              }
            }
          }
          if (spec.ownKey && ownValues > 0 && ownOpened === 0) ownKeyNoneOpen.push({ location, values: ownValues });
          if (spec.ownKey && ownOpened > 0 && acceptIds.size > 0) {
            // The key is proved, so a value under it that does not open is the
            // row's own damage; the operator has named which ones to accept.
            const accepted = ownOnlyFailedIds.filter((rowId) => acceptIds.has(rowId));
            if (accepted.length > 0) {
              acceptedUnopenable.push({ location, ids: accepted });
              unopenableRows -= accepted.length;
              const acceptedSet = new Set(accepted);
              for (let i = unopenableIds.length - 1; i >= 0; i--) if (acceptedSet.has(unopenableIds[i]!)) unopenableIds.splice(i, 1);
            }
          }
          if (plaintextRows > 0) plaintext.push({ location, rows: plaintextRows });
          if (unopenableRows > 0) unopenable.push(spec.ownKey ? { location, rows: unopenableRows, ids: unopenableIds } : { location, rows: unopenableRows });
        });
      } catch (err) {
        const message = describeRowError(err);
        errors.push({ location, error: message });
        logger.error(`[secret-rotation] verify could not read ${location}: ${message}`);
      }
    }

    const table: KeyIdRowCount[] = [];
    const locations = [...counts.keys()].sort(signingKeyFirst);
    for (const location of locations) {
      for (const [keyId, rows] of counts.get(location)!) table.push({ location, keyId, rows });
    }

    const keyProof = tally.result(activeKeyId);
    return {
      activeKeyId,
      keyProof,
      manifestSigningKey,
      table,
      outstandingRows,
      unopenable: sortSigningKeyFirst(unopenable),
      plaintext: sortSigningKeyFirst(plaintext),
      acceptedUnopenable,
      ownKeyNoneOpen,
      skippedMissingTables,
      skippedMissingColumns,
      errors,
      ok: manifestSigningKey.ok && outstandingRows === 0 && unopenable.length === 0 && plaintext.length === 0
        && errors.length === 0
        && activeKeyProved(keyProof),
    };
  };

  return options.executor ? run() : withSystemDbAccessContext(run);
}

/**
 * Human-readable report lines: the signing key first, then the count-only
 * table, then transient holders and the closing lines. Never includes a
 * sealed value.
 */
/** What an operator does about MFA rows that do not open: fix the key, or reset those users' second factor. */
function mfaUnopenableHint(verify: VerifyRegisteredSecretsResult, u: { location: string; rows: number; ids?: string[] }): string {
  const noneOpen = verify.ownKeyNoneOpen.find((o) => o.location === u.location);
  if (noneOpen) {
    return ` (none of the ${noneOpen.values} value(s) under the MFA key open with MFA_ENCRYPTION_KEY: set it to the value the API uses)`;
  }
  const ids = u.ids ?? [];
  const listed = ids.length < u.rows ? ` (first ${ids.length})` : '';
  return ` — user id(s)${listed}: ${ids.join(', ')}. Other values under the MFA key open, so either these rows are damaged or `
    + 'were sealed under an earlier MFA key, or MFA_ENCRYPTION_KEY here is an earlier key and these rows are current: compare '
    + 'its digest with the API\'s. If they match, reset these users\' second factor so they enrol again; values under the MFA '
    + 'key do not depend on the general key, and --accept-unopenable-mfa-users=<ids> lets verify pass naming them';
}

/** Whether the verify pass may report success: stored values done and every countable holder counted with nothing old. */
export function rotationVerifyPassed(verify: VerifyRegisteredSecretsResult, transient: readonly TransientHolderReport[]): boolean {
  return verify.ok && transientOldKeyItems(transient) === 0 && transientHoldersIncomplete(transient).length === 0;
}

export function formatRotationReport(input: {
  verify?: VerifyRegisteredSecretsResult;
  transient: readonly TransientHolderReport[];
  /** The apply / dry run's pre-write key proof; verify carries its own. */
  keyProof?: KeyProof;
}): string[] {
  const lines: string[] = [];
  const { verify, transient } = input;
  const keyProof = verify?.keyProof ?? input.keyProof;
  if (keyProof) {
    lines.push(...formatKeyProof(keyProof));
    lines.push('');
  }
  if (verify) {
    const m = verify.manifestSigningKey;
    lines.push(`Active key id: ${verify.activeKeyId}`);
    lines.push(
      `Agent update signing key (${MANIFEST_LOCATION}): ${m.activeRows} active row(s), `
      + `${m.openedWithActiveKey} open with the active key — ${m.ok ? 'OK' : 'NOT OK'}`,
    );
    lines.push('');
    lines.push('location | key id | rows');
    for (const row of verify.table) lines.push(`${row.location} | ${row.keyId} | ${row.rows}`);
    if (verify.unopenable.length > 0) {
      lines.push('');
      lines.push('location | could not be opened | rows');
      for (const u of verify.unopenable) {
        const ownKey = encryptedColumnRegistry.find((s) => `${s.table}.${s.column}` === u.location)?.ownKey;
        lines.push(`${u.location} | could not be opened | ${u.rows}${ownKey === 'mfa' ? mfaUnopenableHint(verify, u) : ''}`);
      }
    }
    for (const a of verify.acceptedUnopenable) {
      lines.push(`${a.location} | accepted as not opening (--accept-unopenable-mfa-users): ${a.ids.join(', ')}`);
    }
    lines.push('');
    lines.push(`Rows under a key id other than the active one: ${verify.outstandingRows}`);
    lines.push(`Rows holding a value that could not be opened: ${verify.unopenable.reduce((n, u) => n + u.rows, 0)}`);
    for (const p of verify.plaintext) lines.push(`${p.location} | secret never sealed | ${p.rows}`);
    lines.push(`Rows holding a secret that was never sealed: ${verify.plaintext.reduce((n, p) => n + p.rows, 0)}`);
    if (verify.skippedMissingTables.length > 0) {
      lines.push(`Tables not present (skipped): ${verify.skippedMissingTables.join(', ')}`);
    }
    for (const e of verify.errors) lines.push(`Could not read ${e.location}: ${e.error}`);
  }
  if (transient.length > 0) {
    lines.push('');
    lines.push('Transient holders (not re-sealed; they expire on their own):');
    for (const r of transient) {
      lines.push(r.status === 'counted'
        ? `${r.name}: ${r.liveItems ?? 0} live item(s), ${r.oldKeyItems ?? 0} under an old key id — lifetime: ${r.lifetime}`
        : r.status === 'fixed_wait'
          ? `${r.name}: cleared by waiting — ${r.reason ?? 'no reason given'} — lifetime: ${r.lifetime}`
          : `${r.name}: COULD NOT BE COUNTED — ${r.reason ?? 'no reason given'} — lifetime: ${r.lifetime}`);
    }
  }
  lines.push('');
  lines.push(transientCompletionLine(transient));
  if (verify) {
    const transientOld = transientOldKeyItems(transient);
    const incomplete = transientHoldersIncomplete(transient);
    if (verify.ok && transientOld === 0 && incomplete.length > 0) {
      lines.push(
        `VERIFY INCOMPLETE: ${incomplete.length} transient holder(s) could not be counted (${incomplete.join(', ')}). `
        + 'Every stored value is done; keep the old key configured and re-run when they can be counted.',
      );
    } else if (verify.ok && transientOld === 0) {
      lines.push(`VERIFY OK: every registered value is under key id ${verify.activeKeyId}, every value opens, and the agent update signing key opens with it.`);
    } else {
      const reasons: string[] = [];
      if (!activeKeyProved(verify.keyProof)) {
        const active = activeKeyEntry(verify.keyProof);
        reasons.push(`the active key id ${active.keyId} opens none of the ${active.notOpened} stored value(s) under it`);
      }
      if (!verify.manifestSigningKey.ok) reasons.push('the agent update signing key does not open with the active key');
      if (verify.outstandingRows > 0) reasons.push(`${verify.outstandingRows} row(s) still name another key id`);
      const unopenableRows = verify.unopenable.reduce((n, u) => n + u.rows, 0);
      if (unopenableRows > 0) reasons.push(`${unopenableRows} row(s) hold a value that could not be opened`);
      const plaintextRows = verify.plaintext.reduce((n, p) => n + p.rows, 0);
      if (plaintextRows > 0) reasons.push(`${plaintextRows} row(s) hold a secret that was never sealed (run the re-encryption apply to seal it)`);
      if (verify.errors.length > 0) reasons.push(`${verify.errors.length} location(s) could not be read`);
      if (transientOld > 0) reasons.push(`${transientOld} transient item(s) still carry an old key id`);
      if (incomplete.length > 0) reasons.push(`${incomplete.length} transient holder(s) could not be counted`);
      lines.push(`VERIFY FAILED: ${reasons.join('; ')}. Keep the old key configured.`);
    }
    lines.push(keyProofSummary(verify.keyProof));
    lines.push(KEY_PROOF_CAVEAT);
  }
  return lines;
}
