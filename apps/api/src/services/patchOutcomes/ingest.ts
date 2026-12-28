import { and, eq, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  installOutcomeEntrySchema,
  repairResultEntrySchema,
  verifyResultEntrySchema,
  type OutcomeFailureClass,
  type PatchOutcome,
  type PatchOutcomeKind,
  type PatchRestoreResult,
} from '@breeze/shared';
import { deviceCommands, devices, patchInstallOutcomes } from '../../db/schema';
import { PG_UUID_REGEX } from '../../utils/uuid';
import { classifyOutcomeFailure } from '../patchFailureClass';
import type { PatchFinalizerExecutor } from '../patchJobFinalizer';
import { boundRefsForCommand, isPatchOutcomeCommandType, providerKeyFromObject, type BoundRef } from './binding';
import { patchProviderKey, providerKeyString, type ProviderKey } from './providerKey';

/**
 * Records what each install, restore, repair and verify did (#14129, plan W2a Task 3, spec §7.2).
 *
 * One call per command result, with or without a `patchJobId`. Every row is bound to the command the
 * server sent (`binding.ts`): an entry naming a package that command did not name, a duplicate, or one
 * that fails the shared validators (contract C4) is dropped and counted in one warning line, and the
 * rest are stored. Package ids come from the server's record, versions from the validated entry, and
 * the device facts (agent version, OS build, arch) from the devices row: nothing from the shared
 * `patches` row describes the device. Inserts are `ON CONFLICT DO NOTHING` on
 * `(reported_by_command_id, source, package_id, kind)`, so a redelivered result stores nothing and
 * returns nothing.
 */

/** One row this call stored. Later steps (broken installs, alerts, events) act only on these. */
export type StoredOutcome = {
  id: string;
  kind: PatchOutcomeKind;
  key: ProviderKey;
  outcome: PatchOutcome;
  bound: boolean;
  fromVersion: string | null;
  expectedVersion: string | null;
  actedVersion: string | null;
  toVersion: string | null;
  failureClass: OutcomeFailureClass | null;
  /** The install the row describes. */
  commandId: string;
  patchJobId: string | null;
  patchId: string | null;
  interrupted: boolean;
  rebootPending: boolean;
  /** For an `install` row: the agent's one restore attempt, if any. */
  restore: PatchRestoreResult | null;
  /** For an `install` row: what the agent said of it (winget's view), when it said one of these. */
  reportedStatus: ReportedStatus | null;
};

export type ReportedStatus = 'installed' | 'skipped' | 'failed';

type OutcomeInsert = typeof patchInstallOutcomes.$inferInsert;
type DeviceFacts = { agentVersion: string | null; osBuild: string | null; arch: string | null };
type Entry = Record<string, unknown>;
type Restore = { result: PatchRestoreResult; version: string | null; wingetCode: string | null; installerExitCode: number | null };
type Draft = { row: OutcomeInsert; restore: PatchRestoreResult | null; reportedStatus?: ReportedStatus | null };

const settledSchema = verifyResultEntrySchema.shape.settled.unwrap();
const verifyBaseSchema = verifyResultEntrySchema.omit({ settled: true });

/** The agent reports "" for a version it did not read; the tables store NULL. */
const version = (value: string | undefined): string | null => (value ? value : null);
const truncate = (value: string | null | undefined, max: number): string | null =>
  value ? value.slice(0, max) : null;

function asRecord(value: unknown): Entry | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Entry) : null;
}

function parseSummary(stdout: string | undefined): Entry | null {
  if (!stdout) return null;
  try {
    return asRecord(JSON.parse(stdout));
  } catch {
    return null;
  }
}

function resultEntries(summary: Entry | null): Entry[] {
  const results = summary?.results;
  return Array.isArray(results) ? results.map(asRecord).filter((e): e is Entry => e !== null) : [];
}

function reportedStatusOf(entry: Entry | undefined): ReportedStatus | null {
  const status = entry?.status;
  return status === 'installed' || status === 'skipped' || status === 'failed' ? status : null;
}

function patchJobIdOf(payload: unknown): string | null {
  const value = asRecord(payload)?.patchJobId;
  return typeof value === 'string' && PG_UUID_REGEX.test(value) ? value : null;
}

/** C3: a restore's outcome is the state after it. The agent says `failed` when its read did not find
 *  the app present, which may be an unreadable state, so it is `unverified`, not `missing`. */
const RESTORE_OUTCOME: Record<PatchRestoreResult, PatchOutcome> = { restored: 'updated', failed: 'unverified' };

/** C3: a verify row describes the state now. */
const VERIFY_OUTCOME: Record<'present' | 'absent' | 'unknown', PatchOutcome> = {
  present: 'unchanged', absent: 'missing', unknown: 'unverified',
};

/** Find the bound ref an install entry describes: by the patch id the server sent, else by its package. */
function bindInstallEntry(entry: Entry, bound: readonly BoundRef[]): BoundRef | null {
  const id = typeof entry.id === 'string' ? entry.id : typeof entry.patchId === 'string' ? entry.patchId : null;
  if (id) {
    const byId = bound.find((r) => r.patchId !== null && r.patchId === id);
    if (byId) return byId;
  }
  if (typeof entry.externalId === 'string') {
    const key = patchProviderKey({ source: '', externalId: entry.externalId });
    if (key) {
      const k = providerKeyString(key);
      return bound.find((r) => providerKeyString(r.key) === k) ?? null;
    }
  }
  return null;
}

/** The install row (and its restore row) for a validated install-shaped entry. */
function installDrafts(
  fields: z.infer<typeof installOutcomeEntrySchema>,
  ref: BoundRef,
  base: { orgId: string; deviceId: string; commandId: string; reportedBy: string; patchJobId: string | null; facts: DeviceFacts },
  reportedStatus: ReportedStatus | null,
): Draft[] {
  const restore: Restore | null = fields.restore?.attempted
    ? {
        result: fields.restore.result,
        version: version(fields.restore.version),
        wingetCode: fields.restore.wingetCode ?? null,
        installerExitCode: fields.restore.installerExitCode ?? null,
      }
    : null;
  const common = {
    orgId: base.orgId,
    deviceId: base.deviceId,
    commandId: base.commandId,
    reportedByCommandId: base.reportedBy,
    patchJobId: base.patchJobId,
    patchId: ref.patchId,
    source: ref.key.provider,
    packageId: ref.key.packageId,
    bound: true,
    agentVersion: base.facts.agentVersion,
    osBuild: base.facts.osBuild,
    arch: base.facts.arch,
  } satisfies Partial<OutcomeInsert>;
  const wingetCode = fields.wingetCode ?? null;
  const installerExitCode = fields.installerExitCode ?? null;
  const timedOut = fields.timedOut ?? false;
  const drafts: Draft[] = [{
    row: {
      ...common,
      kind: 'install',
      fromVersion: version(fields.fromVersion),
      expectedVersion: version(fields.expectedVersion),
      actedVersion: version(fields.actedVersion),
      toVersion: version(fields.toVersion),
      outcome: fields.outcome,
      failureClass: classifyOutcomeFailure({ wingetCode, installerExitCode, timedOut }),
      wingetCode,
      installerExitCode,
      timedOut,
      interrupted: fields.interrupted ?? false,
      rebootPending: fields.rebootRequired ?? false,
    },
    restore: restore?.result ?? null,
    reportedStatus,
  }];
  if (restore) {
    drafts.push({
      row: {
        ...common,
        kind: 'restore',
        actedVersion: restore.version,
        outcome: RESTORE_OUTCOME[restore.result],
        failureClass: classifyOutcomeFailure({ wingetCode: restore.wingetCode, installerExitCode: restore.installerExitCode, timedOut: false }),
        wingetCode: restore.wingetCode,
        installerExitCode: restore.installerExitCode,
      },
      restore: null,
    });
  }
  return drafts;
}

export async function ingestPatchOutcomes(params: {
  command: typeof deviceCommands.$inferSelect;
  orgId: string;
  deviceId: string;
  stdout: string | undefined;
  executor: PatchFinalizerExecutor;
}): Promise<StoredOutcome[]> {
  const { command, orgId, deviceId, stdout, executor } = params;
  if (!isPatchOutcomeCommandType(command.type)) return [];

  const bound = await boundRefsForCommand(command, executor);
  if (bound.length === 0) return [];
  const boundByKey = new Map(bound.map((r) => [providerKeyString(r.key), r]));

  const [device] = await executor
    .select({ agentVersion: devices.agentVersion, osBuild: devices.osBuild, arch: devices.architecture })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);
  // Bounded as the table's CHECK bounds them.
  const facts: DeviceFacts = {
    agentVersion: truncate(device?.agentVersion, 64),
    osBuild: truncate(device?.osBuild, 64),
    arch: truncate(device?.arch, 32),
  };

  const summary = parseSummary(stdout);
  const verified = summary !== null && typeof summary.outcomeVerification === 'number' && summary.outcomeVerification >= 1;
  const patchJobId = patchJobIdOf(command.payload);
  const own = { orgId, deviceId, commandId: command.id, reportedBy: command.id, patchJobId, facts };

  const drafts: Draft[] = [];
  const taken = new Set<string>();
  let dropped = 0;
  const take = (ref: BoundRef, kind: PatchOutcomeKind): boolean => {
    const k = `${kind}|${providerKeyString(ref.key)}`;
    if (taken.has(k)) return false;
    taken.add(k);
    return true;
  };

  if (command.type === 'install_patches') {
    if (!verified) {
      // An agent that does not verify (or a result with no readable summary): one unverified row
      // per bound package, so the attempt is on record. Nothing is read from the result.
      const entries = resultEntries(summary);
      for (const ref of bound) {
        take(ref, 'install');
        const reported = entries.find((e) => bindInstallEntry(e, [ref]) !== null);
        drafts.push({
          row: {
            orgId, deviceId, kind: 'install', commandId: command.id, reportedByCommandId: command.id, patchJobId,
            patchId: ref.patchId, source: ref.key.provider, packageId: ref.key.packageId, outcome: 'unverified',
            bound: true, agentVersion: facts.agentVersion, osBuild: facts.osBuild, arch: facts.arch,
          },
          restore: null,
          reportedStatus: reportedStatusOf(reported),
        });
      }
    } else {
      for (const entry of resultEntries(summary)) {
        // Entries for refs the agent did not verify (a Microsoft KB, a rollback) carry no outcome.
        if (entry.outcome === undefined && entry.provider === undefined) continue;
        const parsed = installOutcomeEntrySchema.safeParse(entry);
        const ref = parsed.success ? bindInstallEntry(entry, bound) : null;
        if (!parsed.success || !ref || !take(ref, 'install')) {
          dropped++;
          continue;
        }
        drafts.push(...installDrafts(parsed.data, ref, own, reportedStatusOf(entry)));
      }
    }
  } else if (verified && command.type === 'verify_packages') {
    for (const entry of resultEntries(summary)) {
      const parsed = verifyBaseSchema.safeParse(entry);
      const ref = parsed.success ? boundByKey.get(providerKeyString({ provider: parsed.data.provider, packageId: parsed.data.packageId })) : undefined;
      if (!parsed.success || !ref || !take(ref, 'verify')) {
        dropped++;
        continue;
      }
      drafts.push({
        row: {
          orgId, deviceId, kind: 'verify', commandId: command.id, reportedByCommandId: command.id, patchJobId: null,
          patchId: null, source: ref.key.provider, packageId: ref.key.packageId,
          outcome: VERIFY_OUTCOME[parsed.data.state], toVersion: version(parsed.data.installedVersion), bound: true,
          agentVersion: facts.agentVersion, osBuild: facts.osBuild, arch: facts.arch,
        },
        restore: null,
      });
      if (entry.settled !== undefined) {
        const settled = await bindSettled(entry.settled, ref, deviceId, executor);
        if (!settled) {
          dropped++;
          continue;
        }
        drafts.push(...installDrafts(settled.fields, settled.ref, {
          ...own, commandId: settled.commandId, patchJobId: settled.patchJobId,
        }, null));
      }
    }
  } else if (verified && command.type === 'repair_package') {
    for (const entry of resultEntries(summary)) {
      const parsed = repairResultEntrySchema.safeParse(entry);
      const ref = parsed.success ? boundByKey.get(providerKeyString({ provider: parsed.data.provider, packageId: parsed.data.packageId })) : undefined;
      if (!parsed.success || !ref || !take(ref, 'repair')) {
        dropped++;
        continue;
      }
      const wingetCode = parsed.data.wingetCode ?? null;
      const installerExitCode = parsed.data.installerExitCode ?? null;
      const timedOut = parsed.data.timedOut ?? false;
      drafts.push({
        row: {
          orgId, deviceId, kind: 'repair', commandId: command.id, reportedByCommandId: command.id, patchJobId: null,
          patchId: null, source: ref.key.provider, packageId: ref.key.packageId, outcome: parsed.data.outcome,
          actedVersion: version(parsed.data.actedVersion), toVersion: version(parsed.data.toVersion), bound: true,
          failureClass: classifyOutcomeFailure({ wingetCode, installerExitCode, timedOut }),
          wingetCode, installerExitCode, timedOut,
          agentVersion: facts.agentVersion, osBuild: facts.osBuild, arch: facts.arch,
        },
        restore: null,
      });
    }
  }

  if (dropped > 0) {
    console.warn('[patchOutcomes] dropped result entries that were unbound, duplicated or invalid', {
      commandId: command.id, commandType: command.type, deviceId, dropped,
    });
  }
  if (drafts.length === 0) return [];

  const inserted = await executor
    .insert(patchInstallOutcomes)
    .values(drafts.map((d) => d.row))
    .onConflictDoNothing({
      target: [
        patchInstallOutcomes.reportedByCommandId,
        patchInstallOutcomes.source,
        patchInstallOutcomes.packageId,
        patchInstallOutcomes.kind,
      ],
    })
    .returning();

  // RETURNING carries only the rows that went in; map them back to their drafts in draft order.
  const byKey = new Map(inserted.map((r) => [`${r.kind}|${r.source}|${r.packageId}`, r]));
  const stored: StoredOutcome[] = [];
  for (const draft of drafts) {
    const r = byKey.get(`${draft.row.kind}|${draft.row.source}|${draft.row.packageId}`);
    if (!r) continue;
    stored.push({
      id: r.id,
      kind: r.kind,
      key: { provider: r.source, packageId: r.packageId },
      outcome: r.outcome,
      bound: r.bound,
      fromVersion: r.fromVersion,
      expectedVersion: r.expectedVersion,
      actedVersion: r.actedVersion,
      toVersion: r.toVersion,
      failureClass: r.failureClass,
      commandId: r.commandId,
      patchJobId: r.patchJobId,
      patchId: r.patchId,
      interrupted: r.interrupted,
      rebootPending: r.rebootPending,
      restore: draft.restore,
      reportedStatus: draft.reportedStatus ?? null,
    });
  }
  return stored;
}

/**
 * A `settled` block (plan P5) is accepted only when its `commandId` is an `install_patches` command of
 * this same device whose stored payload named this package. Anything else is dropped.
 */
async function bindSettled(
  value: unknown,
  verifyRef: BoundRef,
  deviceId: string,
  executor: PatchFinalizerExecutor,
): Promise<{ fields: z.infer<typeof settledSchema>; ref: BoundRef; commandId: string; patchJobId: string | null } | null> {
  const parsed = settledSchema.safeParse(value);
  if (!parsed.success) return null;
  // The settled block names its own package too; it must be the verify entry's.
  const named = providerKeyFromObject({ provider: parsed.data.provider, packageId: (asRecord(value)?.packageId as unknown) });
  if (named && providerKeyString(named) !== providerKeyString(verifyRef.key)) return null;
  const [install] = await executor
    .select({ id: deviceCommands.id, type: deviceCommands.type, payload: deviceCommands.payload })
    .from(deviceCommands)
    .where(and(eq(deviceCommands.id, parsed.data.commandId), eq(deviceCommands.deviceId, deviceId)))
    .limit(1);
  if (!install || install.type !== 'install_patches') return null;
  // One settled answer per install and package. A device repeats the check for weeks; only its first
  // answer about an install says something new.
  const [settledBefore] = await executor
    .select({ id: patchInstallOutcomes.id })
    .from(patchInstallOutcomes)
    .where(and(
      eq(patchInstallOutcomes.commandId, install.id),
      eq(patchInstallOutcomes.deviceId, deviceId),
      eq(patchInstallOutcomes.kind, 'install'),
      eq(patchInstallOutcomes.source, verifyRef.key.provider),
      sql`lower(${patchInstallOutcomes.packageId}) = lower(${verifyRef.key.packageId})`,
      ne(patchInstallOutcomes.reportedByCommandId, install.id),
    ))
    .limit(1);
  if (settledBefore) return null;
  const installRefs = await boundRefsForCommand(install, executor);
  const k = providerKeyString(verifyRef.key);
  const ref = installRefs.find((r) => providerKeyString(r.key) === k);
  if (!ref) return null;
  return { fields: parsed.data, ref, commandId: install.id, patchJobId: patchJobIdOf(install.payload) };
}

