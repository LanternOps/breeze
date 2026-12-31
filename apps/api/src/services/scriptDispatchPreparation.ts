import { eq } from 'drizzle-orm';
import type { RestorePointRequestBlock } from '@breeze/shared';
import { db, getCurrentDbAccessContext } from '../db';
import { users } from '../db/schema';
import { resolveRestorePointRequest } from './restorePointRequest';
import type { DispatchScriptInput } from './scriptDispatch';
import { devicesOutsideRequesterScriptAuthority } from './scriptRequesterAuthority';
import { readInSystemContext } from './systemReadContext';
import { deviceTenantAcceptsCommand } from './tenantWorkEligibility';

/**
 * The reads of a script dispatch that need system scope (#15416).
 *
 * `dispatchScriptToDevice` writes `script_executions` on the caller's
 * transaction, which holds locks on the device and the organization from then
 * on. A second connection opened after that can wait for a session that waits
 * for the first one, and nothing ends that wait. So:
 *
 *  - in a SYSTEM context (workers, automations, AI tools) these reads join the
 *    caller's transaction, and dispatch makes them itself;
 *  - a caller whose transaction has a tenant scope (a manual run, a flow run)
 *    calls `prepareScriptDispatches` BEFORE it opens that transaction and
 *    passes the result as `preparation`.
 */

type PreparedDevice = Pick<DispatchScriptInput['device'], 'id' | 'orgId' | 'siteId' | 'osType'>;
type PreparedRun = Pick<DispatchScriptInput, 'source' | 'createdBy' | 'triggeredBy'>;
type PreparedActor = Pick<PreparedRun, 'createdBy' | 'triggeredBy'>;

export interface ScriptActorProbe {
  /** False when the id is not a `users` row (an agent or other synthetic principal). */
  isRealUser: boolean;
  /** The delivery check would cancel this requester's command (#13624). */
  requesterOutsideAuthority: boolean;
}

export interface ScriptDispatchFacts {
  /** What the facts were read for; dispatch refuses them for anything else. */
  device: PreparedDevice;
  createdBy: string | null;
  triggeredBy: string | null;
  tenantAccepts: boolean;
  actor: ScriptActorProbe;
  /** Resolved only: its ledger row is written by dispatch, with the command. */
  restorePoint: RestorePointRequestBlock | null;
}

/**
 * One device's facts, or the failure of its reads. Dispatch rethrows that
 * failure, and the caller decides what else it ends (see
 * `prepareScriptDispatches`).
 */
export type ScriptDispatchPreparation = { ok: true; facts: ScriptDispatchFacts } | { ok: false; error: unknown };

/** The device changed between the preparation and the dispatch: prepare again. */
export class StaleScriptPreparationError extends Error {
  constructor(readonly deviceId: string) {
    super(`script dispatch preparation is out of date for device ${deviceId}`);
    this.name = 'StaleScriptPreparationError';
  }
}

/**
 * The facts dispatch must use, or null when it may read them itself: only in a
 * system context, or with none held.
 */
export function preparedFactsFor(
  preparation: ScriptDispatchPreparation | undefined,
  device: PreparedDevice,
  actor: PreparedActor,
): ScriptDispatchFacts | null {
  if (!preparation) {
    const held = getCurrentDbAccessContext()?.scope;
    if (held && held !== 'system') {
      throw new Error(`a script dispatch in a held ${held} context needs a preparation (prepareScriptDispatches)`);
    }
    return null;
  }
  if (!preparation.ok) throw preparation.error;
  const { device: read, createdBy, triggeredBy } = preparation.facts;
  // A caller's mistake, not a changed device, so preparing again cannot help.
  if (createdBy !== (actor.createdBy ?? null) || triggeredBy !== (actor.triggeredBy ?? null)) {
    throw new Error(`script dispatch preparation for device ${device.id} was read for another actor`);
  }
  if (read.id !== device.id || read.orgId !== device.orgId || read.siteId !== device.siteId || read.osType !== device.osType) {
    throw new StaleScriptPreparationError(device.id);
  }
  return preparation.facts;
}

/**
 * Whether the acting id is a `users` row, and whether delivery would accept the
 * requester on this device. System scope, because a tenant-scoped `users` read
 * can hide a partner-level person (#4299).
 *
 * One probe for both columns: every real caller passes the SAME id for
 * triggeredBy and createdBy, or supplies only one.
 * Authority is asked only for a real `createdBy`.
 */
export async function probeScriptActor(run: PreparedActor, device: PreparedDevice): Promise<ScriptActorProbe> {
  const candidateId = run.createdBy ?? run.triggeredBy ?? null;
  if (!candidateId) return { isRealUser: true, requesterOutsideAuthority: false };
  return readInSystemContext(async () => {
    const [userRow] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, candidateId))
      .limit(1);
    if (!userRow) return { isRealUser: false, requesterOutsideAuthority: false };
    const requesterOutsideAuthority = run.createdBy
      ? (await devicesOutsideRequesterScriptAuthority(db, run.createdBy, [device])).size > 0
      : false;
    return { isRealUser: true, requesterOutsideAuthority };
  });
}

/** The System Restore checkpoint decision for this run (#4609 W05). Writes nothing. */
export function resolveScriptRestorePoint(source: DispatchScriptInput['source'], device: PreparedDevice): Promise<RestorePointRequestBlock | null> {
  return resolveRestorePointRequest({
    deviceId: device.id,
    osType: device.osType,
    trigger: 'script',
    label: source.kind === 'saved' ? `run script ${source.script.name}`
      : source.kind === 'proposal' ? 'run reviewed script'
        : 'run command',
  });
}

async function readFacts(run: PreparedRun, device: PreparedDevice): Promise<ScriptDispatchFacts> {
  const facts: ScriptDispatchFacts = {
    device: { id: device.id, orgId: device.orgId, siteId: device.siteId, osType: device.osType },
    createdBy: run.createdBy ?? null,
    triggeredBy: run.triggeredBy ?? null,
    tenantAccepts: await deviceTenantAcceptsCommand({ deviceId: device.id, commandType: 'script' }),
    actor: { isRealUser: true, requesterOutsideAuthority: false },
    restorePoint: null,
  };
  // Dispatch refuses on these, so nothing after them is read.
  if (!facts.tenantAccepts) return facts;
  facts.actor = await probeScriptActor(run, device);
  if (facts.actor.requesterOutsideAuthority) return facts;
  facts.restorePoint = await resolveScriptRestorePoint(run.source, device);
  return facts;
}

/**
 * The facts for every device of a run, on one connection. Call it with no
 * transaction held. A read that fails does not stop the reads of the other
 * devices. Dispatch rethrows it when it reaches that device: a flow run then
 * fails that device only, a manual run ends as a whole.
 */
export async function prepareScriptDispatches(
  run: PreparedRun,
  devices: readonly PreparedDevice[],
): Promise<Map<string, ScriptDispatchPreparation>> {
  const prepared = new Map<string, ScriptDispatchPreparation>();
  if (devices.length === 0) return prepared;
  await readInSystemContext(async () => {
    for (const device of devices) {
      try {
        // Nested, so each device has its own savepoint and one failed read
        // does not abort the others.
        prepared.set(device.id, { ok: true, facts: await readInSystemContext(() => readFacts(run, device)) });
      } catch (error) {
        prepared.set(device.id, { ok: false, error });
      }
    }
  });
  return prepared;
}
