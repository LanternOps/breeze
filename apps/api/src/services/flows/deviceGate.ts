/**
 * #13824 B2a — which of a step's devices this run may act on, for a v2 flow.
 *
 * A step decides its devices (a group, a filter, a list); this only ever
 * removes some of them, in two ways:
 *  - a webhook delivery that names devices at the trigger's `devicePath`
 *    narrows every step to those (`trigger.webhook.onlyDeviceIds`, read from
 *    the verified body at ingest). Naming a device the step does not target
 *    adds nothing;
 *  - a device another run of the flow has is left out (quietPeriod.ts). A run
 *    a person, the API or an AI tool call started is never held back, but it
 *    holds its devices against the triggers that follow.
 *
 * Both event-started and schedule-started runs resolve a step's target through
 * the same code and pass here afterwards, so they reach the same devices.
 * A v1 publication is not gated, nor is a step that only reads, or an external
 * tool's step: Breeze does not know which of its arguments name devices.
 */
import { QUIET_PERIOD_MINUTES } from '@breeze/shared';
import type { FlowRunRow } from '../../db/schema/flowRuns';
import { claimFlowDevices } from './quietPeriod';

type GatedRun = Pick<FlowRunRow, 'flowId' | 'orgId' | 'dedupeKey' | 'triggerKind' | 'triggerPayload'>;

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const NO_RELEASE = async (): Promise<void> => {};

/**
 * The instant a run was triggered (`trigger.firedAt`: the schedule slot, the
 * event's time, the delivery's receipt), which is when its quiet period starts.
 * Not the moment a worker reached the step: queue delay varies, and an hourly
 * schedule with a 60-minute period would then cover its own next slot. Now,
 * when the instant is unusable or ahead of this clock.
 */
export function triggerInstant(firedAt: unknown): Date {
  const now = Date.now();
  const at = typeof firedAt === 'string' ? Date.parse(firedAt) : Number.NaN;
  return new Date(Number.isFinite(at) ? Math.min(at, now) : now);
}

interface GateRule {
  quietMinutes: number;
  /** Lower-case device ids the delivery names; null when the run is not narrowed. */
  only: ReadonlySet<string> | null;
}

/** The rule of this run, or null when nothing can be left out (a v1 publication; no quiet period and no narrowing). */
export function deviceGateRule(run: GatedRun, definition: unknown): GateRule | null {
  if (!isRecord(definition) || definition.version !== 2) return null;
  const quiet = definition.quietPeriodMinutes;
  const quietMinutes = typeof quiet === 'number' ? quiet : QUIET_PERIOD_MINUTES.default;
  let only: ReadonlySet<string> | null = null;
  if (run.triggerKind === 'webhook') {
    const webhook = isRecord(run.triggerPayload) ? run.triggerPayload.webhook : undefined;
    const named = isRecord(webhook) ? webhook.onlyDeviceIds : undefined;
    // Present but unreadable narrows to nothing, never to everything.
    if (named !== undefined) {
      only = new Set(Array.isArray(named) ? named.filter((v): v is string => typeof v === 'string').map((v) => v.toLowerCase()) : []);
    }
  }
  return quietMinutes > 0 || only ? { quietMinutes, only } : null;
}

export interface GatedDevices {
  /** Of `requested`, in order. */
  allowed: string[];
  /** Devices another run of the flow has. */
  covered: number;
  /** One sentence per reason devices were left out. */
  warnings: string[];
  /** Frees the devices claimed here: only when the step certainly did nothing to them. */
  release: () => Promise<void>;
}

const devicesLeftOut = (n: number): string => `${n} device${n === 1 ? '' : 's'} left out: `;

/**
 * `requested` without the devices this run must leave alone. `claimable` (by
 * default all of them) are the ones known to be in the run org; only those are
 * claimed. Throws when the claim cannot be decided; nothing has run then.
 */
export async function gateRunDevices(
  run: GatedRun,
  definition: unknown,
  requested: readonly string[],
  claimable: readonly string[] = requested,
): Promise<GatedDevices> {
  const rule = deviceGateRule(run, definition);
  if (!rule) return { allowed: [...requested], covered: 0, warnings: [], release: NO_RELEASE };

  const { only, quietMinutes } = rule;
  const named = (id: string): boolean => only === null || only.has(id.toLowerCase());
  const narrowed = requested.filter(named);
  const warnings: string[] = [];
  const unnamed = requested.length - narrowed.length;
  if (unnamed > 0) warnings.push(`${devicesLeftOut(unnamed)}the webhook delivery does not name ${unnamed === 1 ? 'it' : 'them'}.`);

  const toClaim = claimable.filter(named);
  if (quietMinutes === 0 || toClaim.length === 0) return { allowed: narrowed, covered: 0, warnings, release: NO_RELEASE };

  const claim = await claimFlowDevices({
    flowId: run.flowId, orgId: run.orgId, token: run.dedupeKey, deviceIds: toClaim, quietMinutes,
    now: triggerInstant(isRecord(run.triggerPayload) ? run.triggerPayload.firedAt : undefined),
  });
  const onDemand = run.triggerKind === 'manual' || run.triggerKind === 'tool';
  if (onDemand || claim.covered.length === 0) return { allowed: narrowed, covered: 0, warnings, release: claim.release };

  const n = claim.covered.length;
  warnings.push(`${devicesLeftOut(n)}another run of this flow has ${n === 1 ? 'it' : 'them'} (quiet period ${quietMinutes} minutes).`);
  const covered = new Set(claim.covered.map((c) => c.deviceId));
  return { allowed: narrowed.filter((id) => !covered.has(id)), covered: n, warnings, release: claim.release };
}

/**
 * `fn`, giving the gate's devices back when it throws. Only for work whose
 * dispatch answers for its own errors (a throw from the dispatch itself is
 * recorded `unknown_outcome`, never rethrown), so a throw means nothing ran.
 */
export async function releasingOnThrow<T>(gate: Pick<GatedDevices, 'release'>, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    await gate.release();
    throw err;
  }
}

/** What a step answers when its devices could not be decided: nothing was dispatched, so a plain failure. */
export function deviceGateFailure(err: unknown): { kind: 'failed'; code: 'step_failed'; message: string; policy: false } {
  console.error('[flows] device gate failed; the step did not run', err);
  return { kind: 'failed', code: 'step_failed', message: 'Breeze could not check which devices another run of this flow has. Nothing was run.', policy: false };
}
