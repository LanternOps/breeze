#!/usr/bin/env tsx
import { closeDb, db, withSystemDbAccessContext } from '../apps/api/src/db';
import { ownKeyUnopenableLine, reencryptRegisteredSecrets } from '../apps/api/src/services/encryptedColumnRegistry';
import { closeRedis, getRedis } from '../apps/api/src/services/redis';
import { getActiveSecretEncryptionKeyId } from '../apps/api/src/services/secretCrypto';
import {
  reportTransientSecretHolders,
  transientRedisTargetLine,
  type TransientHolderReport,
} from '../apps/api/src/services/secretRotationTransientHolders';
import { formatRotationReport, rotationVerifyPassed, verifyRegisteredSecrets } from '../apps/api/src/services/secretRotationVerify';
import { formatKeyProof } from '../apps/api/src/services/secretRotationKeyProof';
import {
  countPsaConnectionsNeedingReconfirmation,
  psaReconfirmationLine,
} from '../apps/api/src/services/secretRotationFingerprints';
import {
  bindingFlagRefusal,
  bindingUpgradePlan,
  formatBindingUpgradePlan,
} from '../apps/api/src/services/secretRotationBindingUpgrade';

/**
 * Re-seals every registered secret under the active key id.
 *
 *   (no flag)   dry run: counts what would change
 *   --apply     writes the re-sealed values
 *   --verify    completion check: counts rows per key id in every registered
 *               location, opens every value, and exits non-zero while any row
 *               names another key id, any value does not open, the active key
 *               id opens none of the values under it, or the agent update
 *               signing key does not open with the active key. Prints which
 *               key ids it proved against stored values. Run it before
 *               removing an old key.
 *
 * Before writing anything (and in a dry run), the tool opens every stored
 * value under the active key id, and up to 50 per other key id, with the
 * material in this environment. It refuses when
 * values under the active key id exist and none open (this environment holds
 * other material under that key id than the API). It also refuses when none
 * exist yet, or when some open and some do not, unless
 * --allow-unproven-active-key is given after comparing digests with the
 * running API (docs/operations/SECRET_ROTATION.md).
 *   --allow-unproven-active-key
 *               write even though stored values do not prove this
 *               environment's material for the active key id (none exist
 *               yet, or some open and some do not).
 *   --accept-unopenable-mfa-users=<id,id>
 *               verify only: MFA values under the MFA key that do not open,
 *               for these user ids, are named as accepted instead of failing
 *               verify. Honoured only while other values under the MFA key
 *               open (the key is proved). Reset those users' second factor
 *               first (docs/operations/SECRET_ROTATION.md).
 *   --allow-binding-upgrade
 *               required when ENABLE_AAD_V3=true: the run then binds unbound
 *               values in every column whose readers all pass the binding,
 *               and lists the columns it will and will not upgrade.
 *   --allow-unproven-mfa-key
 *               rewrap legacy MFA secrets even when values already under the
 *               MFA key do not prove MFA_ENCRYPTION_KEY (none exist, or some
 *               open and some do not). Check the key by hand first
 *               (docs/operations/SECRET_ROTATION.md).
 *
 * Every mode also reports transient holders (queued commands, short-lived
 * Redis records) that still carry an old key id. Counts and key ids only.
 */

function parseIdList(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(',').map((v) => v.trim()).filter((v) => v.length > 0);
}

function parseBatchSize(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error('--batch-size must be a positive integer');
  }
  return parsed;
}

async function transientReport(): Promise<TransientHolderReport[]> {
  const activeKeyId = getActiveSecretEncryptionKeyId();
  if (!activeKeyId) return [];
  // Not inside a database context: each database count opens its own, so a
  // failed count does not abort the next and the Redis scans hold no connection.
  const redis = getRedis();
  console.log(transientRedisTargetLine(redis ? redis.options : null));
  return reportTransientSecretHolders({ executor: db, redis, activeKeyId });
}

/** Count-only line: service desk connections that pause until confirmed again under the active key id. */
async function fingerprintReport(): Promise<string[]> {
  const activeKeyId = getActiveSecretEncryptionKeyId();
  if (!activeKeyId) return [];
  const count = await withSystemDbAccessContext(() => countPsaConnectionsNeedingReconfirmation(db, activeKeyId));
  return [psaReconfirmationLine(count)];
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const batchArg = process.argv.find((arg) => arg.startsWith('--batch-size='));
  const batchSize = parseBatchSize(batchArg?.split('=')[1]);

  if (args.has('--verify')) {
    if (args.has('--apply')) throw new Error('--verify and --apply cannot be combined');
    const acceptArg = process.argv.find((arg) => arg.startsWith('--accept-unopenable-mfa-users='));
    const verify = await verifyRegisteredSecrets({
      batchSize,
      acceptUnopenableMfaUserIds: parseIdList(acceptArg?.split('=')[1]),
    });
    const transient = await transientReport();
    for (const line of formatRotationReport({ verify, transient })) console.log(line);
    for (const line of await fingerprintReport()) console.log(line);
    if (!rotationVerifyPassed(verify, transient)) process.exitCode = 1;
    return;
  }

  const plan = bindingUpgradePlan();
  for (const line of formatBindingUpgradePlan(plan)) console.log(line);
  const refusal = bindingFlagRefusal(plan, args.has('--allow-binding-upgrade'));
  if (refusal) throw new Error(`[secret-rotation] REFUSED: ${refusal}`);

  const dryRun = !args.has('--apply');
  if (dryRun) {
    console.log('[secret-rotation] Dry run only. Re-run with --apply to write rotated ciphertext.');
  }

  const stats = await reencryptRegisteredSecrets({
    dryRun,
    batchSize,
    allowUnprovenMfaKey: args.has('--allow-unproven-mfa-key'),
    allowUnprovenActiveKey: args.has('--allow-unproven-active-key'),
  });
  console.log(JSON.stringify(stats, null, 2));
  if (stats.keyRefusal) {
    for (const line of formatKeyProof(stats.keyProof)) console.log(line);
    console.log(`[secret-rotation] REFUSED: ${stats.keyRefusal}`);
    throw new Error('Secret re-encryption refused: the active key id is not proved; nothing was written');
  }
  for (const r of stats.refused) {
    console.log(`[secret-rotation] REFUSED ${r.table}.${r.column}: ${r.reason} (${r.rowsLeft} row(s) left unchanged)`);
  }
  for (const u of stats.unopenableOwnKeyRows) {
    console.log(`[secret-rotation] NOTE ${u.table}.${u.column}: ${ownKeyUnopenableLine({ unopenedRows: u.rows, ids: u.ids })}`);
  }

  const transient = await transientReport();
  for (const line of formatRotationReport({ transient, keyProof: stats.keyProof })) console.log(line);
  for (const line of await fingerprintReport()) console.log(line);
  console.log(!dryRun
    ? '[secret-rotation] Run --verify before removing an old key.'
    : stats.changed > 0
      ? '[secret-rotation] Re-run with --apply to write these changes, then run --verify before removing an old key.'
      : '[secret-rotation] A dry run showing nothing left to change is not the completion check: run --verify before removing an old key.');

  if (stats.refused.length > 0) {
    throw new Error(`Secret re-encryption refused ${stats.refused.length} location(s); nothing in them was written`);
  }
  if (stats.errors.length > 0) {
    throw new Error(`Secret re-encryption completed with ${stats.errors.length} row error(s)`);
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeRedis().catch(() => undefined);
    await closeDb();
  });
