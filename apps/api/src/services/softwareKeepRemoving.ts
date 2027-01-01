/**
 * Keep removing / stop removing a title from the Software inventory (#8959 W4a).
 *
 * Keep removing writes the title to the organization's Default Blocklist
 * exactly as Deny does (writeInventoryDefaultLists: the same lock, placement
 * check, link, questions and refusals; it creates the list when there is none), then
 * sets `autoRemove` on the title's own rule and turns enforcement on for the
 * list. `remediationOptions.autoUninstall` is never touched, and the call is
 * refused when enforcement is off and the list would remove other titles once
 * it is on, so the other titles on the list stay detected and are not removed. The compliance and
 * remediation workers then remove the flagged title from every device the
 * list governs (per-rule arming, softwarePolicyService.evaluateRuleArming).
 *
 * Stop removing clears the flag, keeps the Deny, and cancels the list's
 * automatic uninstalls of the title that no agent has claimed yet.
 *
 * Both run on the request's DB context, inside its transaction, and hold the
 * organization's default-list lock (taken first, held until the request
 * transaction ends), so a concurrent Approve, Deny, Clear or a second keep
 * removing call waits rather than interleaving with the check and the write.
 * The caller (the route, or the AI tool) has already applied devices.write, devices.execute,
 * MFA and the organization-wide governance gate.
 *
 * A title that is newly armed also starts the list's given-up devices again
 * (`restartGivenUpDevices`): the attempt counter is one per device and policy,
 * so a title that failed five times otherwise holds every other one.
 */
import { and, asc, eq, isNull, or, sql } from 'drizzle-orm';
import {
  ERROR_CODES,
  type KeepRemovingResult,
  type SoftwareListConfirm,
  type SoftwareTitleKey,
} from '@breeze/shared';
import { titleKeyIdentity } from '@breeze/shared/validators';
import { db, withDbTransaction, withDbTransactionAndItsCommitWork } from '../db';
import { devices, softwareComplianceStatus, softwarePolicies, type SoftwarePolicyRemediationOptions, type SoftwarePolicyRuleDefinition, type SoftwarePolicyRulesDefinition } from '../db/schema';
import { scheduleSoftwareComplianceCheck } from '../jobs/softwareComplianceWorker';
import type { AuthContext } from '../middleware/auth';
import { bumpApprovalGeneration } from './approvalGeneration';
import type { RouteAuditInput } from './auditEvents';
import { captureException } from './sentry';
import {
  DEFAULT_ALLOWLIST_NAME,
  DEFAULT_BLOCKLIST_NAME,
  ruleMatchesTitle,
  takeDefaultListsLock,
  type DefaultListTx,
} from './softwareInventoryDefaultLists';
import { startWaitsWithoutWaiting } from './softwareInventoryDenial';
import type { ListAnswersNotReady } from './softwareListAnswersReady';
import { checkKeepRemovingListAnswers, writeInventoryDefaultLists } from './softwareInventoryPolicy';
import { evaluateRuleArming, matchesSoftwareRule, readSoftwarePolicyAutoUninstall, recordSoftwarePolicyAudit } from './softwarePolicyService';
import { cancelAutomaticPolicyUninstalls } from './softwarePolicyUninstallCancel';
import { readRuleList } from './softwarePolicyRuleLists';
import { SOFTWARE_POLICY_CHANGED_CODE, SOFTWARE_POLICY_CHANGED_MESSAGE } from './softwarePolicyRemovalArming';
import { isProtectedSoftwareTitle, PROTECTED_SOFTWARE_TITLE_CODE, PROTECTED_SOFTWARE_TITLE_MESSAGE } from './softwareProtectedTitles';

export const KEEP_REMOVING_AUDIT_ACTIONS = {
  on: 'inventory_keep_removing_on',
  off: 'inventory_keep_removing_off',
} as const;

export const STOP_REMOVING_CANCEL_REASON = 'Keep removing was turned off for this application';

export interface KeepRemovingParams {
  auth: AuthContext;
  /** Resolved and checked against the Breeze-managed organizations by the route. */
  orgId: string;
  titles: SoftwareTitleKey[];
  actorUserId: string;
  /** The write is the assistant's: refused, as its Approve and Deny are, when the default configuration policy carries other settings of its own. Default 'user'. */
  actor?: 'user' | 'ai';
  audit: (event: RouteAuditInput) => void;
  /** Keep removing: the questions of the Deny that the person answered yes. */
  confirm?: SoftwareListConfirm;
  /**
   * For a caller that goes on to lock devices and commands in the same
   * transaction (a removal run): the restart of given-up devices and the audit
   * rows are left to it, as the outcome's `finish`, because compliance rows are
   * the last lock there (`softwareRemoval/run.ts`).
   */
  deferFinish?: boolean;
}

export type KeepRemovingOutcome =
  | {
    ok: true;
    result: KeepRemovingResult;
    extras: Record<string, unknown>;
    /** Only with `deferFinish`; to be called once, in the same transaction, which a KeepRemovingHeldError has to undo. Takes the devices the caller already restarted; answers all of them. */
    finish?: (alreadyRestarted: number) => Promise<{ devicesRestarted: number; warning?: string }>;
  }
  | { ok: false; status: 400 | 403 | 409 | 500 | 503; body: Record<string, unknown> };

type StoredRule = Record<string, unknown>;
type StoredRules = Record<string, unknown> & { software: StoredRule[] };

/** Folds a blank vendor to null and drops repeats (first one wins). */
function distinctTitles(titles: SoftwareTitleKey[]): SoftwareTitleKey[] {
  const seen = new Set<string>();
  const out: SoftwareTitleKey[] = [];
  for (const raw of titles) {
    const vendor = typeof raw.vendor === 'string' && raw.vendor.trim() !== '' ? raw.vendor : null;
    const identity = titleKeyIdentity({ name: raw.name, vendor });
    if (seen.has(identity)) continue;
    seen.add(identity);
    out.push({ name: raw.name, vendor });
  }
  return out;
}

/**
 * Titles keep removing refuses before anything is read: the Breeze agent and
 * Breeze Assist (the command queue refuses their uninstall), and a name with
 * `*`, which a person reading the list would take for a wildcard.
 */
export function keepRemovingTitleRefusal(
  titles: readonly SoftwareTitleKey[],
): { status: 400; body: Record<string, unknown> } | null {
  const protectedTitles = titles.filter((title) => isProtectedSoftwareTitle(title.name));
  if (protectedTitles.length > 0) {
    return { status: 400, body: { error: PROTECTED_SOFTWARE_TITLE_MESSAGE, code: PROTECTED_SOFTWARE_TITLE_CODE, titles: protectedTitles } };
  }
  const wildcard = titles.filter((title) => title.name.includes('*'));
  if (wildcard.length > 0) {
    return {
      status: 400,
      body: {
        error: 'Keep removing cannot be turned on for a name that contains *. Add a rule to a blocklist in the policy editor instead.',
        code: ERROR_CODES.KEEP_REMOVING_WILDCARD,
        titles: wildcard,
      },
    };
  }
  return null;
}

function readRules(rules: unknown): StoredRules {
  const raw = (rules && typeof rules === 'object' ? rules : {}) as Record<string, unknown>;
  const software = Array.isArray(raw.software)
    ? raw.software.filter((r): r is StoredRule => !!r && typeof r === 'object').map((r) => ({ ...r }))
    : [];
  return { ...raw, software };
}

/**
 * Sets (`on`) or clears the `autoRemove` flag on each title's own rule: same
 * name and vendor, literal. A person's wildcard pattern is never flagged.
 * Returns the new rules and the titles whose rule changed; the input is not
 * modified.
 */
export function planRuleFlags(
  rules: unknown,
  titles: readonly SoftwareTitleKey[],
  on: boolean,
): { rules: StoredRules; changed: SoftwareTitleKey[] } {
  const next = readRules(rules);
  const changed: SoftwareTitleKey[] = [];
  for (const title of titles) {
    let touched = false;
    for (const rule of next.software) {
      if (!ruleMatchesTitle(rule, title)) continue;
      if (on && rule.autoRemove !== true) {
        rule.autoRemove = true;
        touched = true;
      } else if (!on && 'autoRemove' in rule) {
        delete rule.autoRemove;
        touched = true;
      }
    }
    if (touched) changed.push(title);
  }
  return { rules: next, changed };
}

/**
 * The list's rules for other titles that carry the keep removing flag. While
 * enforcement is off they remove nothing; turning it on would start them. A
 * protected title is never removed, whatever rule names it.
 */
export function otherFlaggedTitles(rules: unknown, titles: readonly SoftwareTitleKey[]): SoftwareTitleKey[] {
  return readRules(rules).software
    .filter((rule) => rule.autoRemove === true
      && !(typeof rule.name === 'string' && isProtectedSoftwareTitle(rule.name))
      && !titles.some((title) => ruleMatchesTitle(rule, title)))
    .map((rule) => ({
      name: typeof rule.name === 'string' ? rule.name : '',
      vendor: typeof rule.vendor === 'string' && rule.vendor !== '' ? rule.vendor : null,
    }));
}

type ArmingState = { rules: unknown; enforceMode: boolean; remediationOptions: unknown };

/**
 * The titles the list did not remove before and does now: those no armed rule
 * of the stored list matched, whichever rule or option armed it. Whether the
 * list is active is not part of it: a list someone switched off keeps its flags,
 * and starts with the same ones when it is active again.
 */
export function newlyArmedTitles(before: ArmingState | null, titles: readonly SoftwareTitleKey[]): SoftwareTitleKey[] {
  if (!before) return [...titles];
  const policy = {
    mode: 'blocklist' as const, isActive: true, enforceMode: before.enforceMode,
    remediationOptions: before.remediationOptions as SoftwarePolicyRemediationOptions | null,
  };
  const armed = readRules(before.rules).software.filter((rule): rule is StoredRule & { name: string } =>
    typeof rule.name === 'string'
    && evaluateRuleArming(policy, { name: rule.name, autoRemove: rule.autoRemove === true }).armed);
  return titles.filter((title) => !armed.some((rule) => matchesSoftwareRule(
    { name: title.name, vendor: title.vendor, version: null, catalogId: null },
    // Any version: a rule limited to some versions already removes those.
    { ...rule, minVersion: undefined, maxVersion: undefined } as unknown as SoftwarePolicyRuleDefinition,
  )));
}

/** How often and how long the restart looks again for a row another transaction holds. */
const RESTART_TRIES = 5;
const RESTART_WAIT_MS = 100;

/**
 * Starts the policy's given-up devices again: counter 0, status `none`, for the
 * rows that stand at `gave_up` and no others (`pending` and `in_progress` are an
 * attempt in flight). Answers on how many devices that starts something: a
 * decommissioned device keeps its row, and is reset but not counted.
 *
 * Lock order. The caller holds the policy row FOR UPDATE. The compliance pass
 * and "remediate now" take the policy FOR KEY SHARE before its rows
 * (settlePolicyForce), so they and this function are apart from each other from
 * the policy row on, and so is the remediation worker's uninstall, which holds
 * the policy FOR SHARE. FOR NO KEY UPDATE would not wait for a pass, which then
 * writes `gave_up` over the restart. A result holds a row first and refers to
 * the policy later, so this never WAITS for a row: a held one is skipped, and looked at again for a moment, since most writers (a result
 * that settles) are done at once. A row still held then belongs to a worker
 * that is on an attempt, which must not be overwritten anyway.
 */
export async function restartGivenUpDevices(policyId: string): Promise<number> {
  const givenUp = and(eq(softwareComplianceStatus.policyId, policyId), eq(softwareComplianceStatus.remediationStatus, 'gave_up'))!;
  let restarted = 0;
  for (let attempt = 1; ; attempt += 1) {
    const free = db.select({ id: softwareComplianceStatus.id }).from(softwareComplianceStatus)
      .where(givenUp).orderBy(softwareComplianceStatus.id).for('update', { skipLocked: true });
    const changed = await db.update(softwareComplianceStatus)
      .set({ uninstallRemediationAttempts: 0, remediationStatus: 'none' })
      .where(and(givenUp, sql`${softwareComplianceStatus.id} IN (${free})`))
      .returning({
        inService: sql<boolean>`EXISTS (SELECT 1 FROM ${devices} d WHERE d.id = ${softwareComplianceStatus}.device_id AND d.status <> 'decommissioned')`,
      });
    restarted += changed.filter((row) => row.inService).length;
    const held = await db.select({ id: softwareComplianceStatus.id }).from(softwareComplianceStatus).where(givenUp);
    if (held.length === 0) return restarted;
    if (attempt >= RESTART_TRIES) {
      console.warn(`[softwareKeepRemoving] ${held.length} given-up device(s) of policy ${policyId} were held by another writer and not started again`);
      return restarted;
    }
    await new Promise((resolve) => setTimeout(resolve, RESTART_WAIT_MS));
  }
}

/** Most titles a refusal names. */
const MAX_NAMED_TITLES = 20;

async function queueComplianceCheck(policyId: string, generation: number): Promise<string | undefined> {
  try {
    await scheduleSoftwareComplianceCheck(policyId, undefined, generation);
    return undefined;
  } catch (error) {
    console.error(`[softwareKeepRemoving] Failed to schedule compliance check for policy ${policyId}:`, error);
    captureException(error);
    return 'The change is saved; the compliance check could not be queued and runs at the next scheduled pass.';
  }
}

function writeAudits(
  params: KeepRemovingParams,
  policy: { id: string; name: string },
  titles: SoftwareTitleKey[],
  on: boolean,
  extra: Record<string, unknown>,
): Promise<unknown> {
  const writes: Promise<void>[] = [];
  for (const title of titles) {
    const details = { softwareName: title.name, vendor: title.vendor, ...extra };
    writes.push(recordSoftwarePolicyAudit({
      orgId: params.orgId,
      policyId: policy.id,
      action: on ? KEEP_REMOVING_AUDIT_ACTIONS.on : KEEP_REMOVING_AUDIT_ACTIONS.off,
      actor: params.actor ?? 'user',
      actorId: params.actorUserId,
      details,
    }));
    params.audit({
      orgId: params.orgId,
      action: on ? 'software_inventory.keep_removing.on' : 'software_inventory.keep_removing.off',
      resourceType: 'software_policy',
      resourceId: policy.id,
      resourceName: policy.name,
      details,
    });
  }
  return Promise.all(writes);
}

/**
 * The organization's Default Blocklist, as the default-list writer finds it
 * (oldest first), locked FOR UPDATE until the request transaction ends: a
 * policy edit cannot change what the refusal judged before the write lands, and
 * a pass or "remediate now" that is running is waited for here, before the
 * removal that may follow waits for its rows (settlePolicyForce).
 */
async function lockDefaultBlocklist(tx: DefaultListTx, orgId: string) {
  const [row] = await tx
    .select({
      enforceMode: softwarePolicies.enforceMode,
      remediationOptions: softwarePolicies.remediationOptions,
      rules: softwarePolicies.rules,
    })
    .from(softwarePolicies)
    .where(and(
      eq(softwarePolicies.orgId, orgId),
      eq(softwarePolicies.name, DEFAULT_BLOCKLIST_NAME),
      eq(softwarePolicies.mode, 'blocklist'),
      isNull(softwarePolicies.managedByLinkId),
    ))
    .orderBy(asc(softwarePolicies.createdAt), asc(softwarePolicies.id))
    .limit(1)
    .for('update');
  return row ?? null;
}

/** Titles of `titles` that an active default list of the organization allows: the Default Allowlist, or `approved` of the Default Blocklist. */
async function titlesOnDefaultAllowlist(orgId: string, titles: SoftwareTitleKey[]): Promise<SoftwareTitleKey[]> {
  const rows = await db
    .select({ mode: softwarePolicies.mode, rules: softwarePolicies.rules })
    .from(softwarePolicies)
    .where(and(
      eq(softwarePolicies.orgId, orgId),
      or(
        and(eq(softwarePolicies.name, DEFAULT_ALLOWLIST_NAME), eq(softwarePolicies.mode, 'allowlist')),
        and(eq(softwarePolicies.name, DEFAULT_BLOCKLIST_NAME), eq(softwarePolicies.mode, 'blocklist')),
      ),
      eq(softwarePolicies.isActive, true),
      isNull(softwarePolicies.managedByLinkId),
    ));
  const rules = rows.flatMap((row) => readRuleList(row.rules, row.mode === 'blocklist' ? 'approved' : 'software'));
  return titles.filter((title) => rules.some((rule) => ruleMatchesTitle(rule, title)));
}

/** A device that the list just took over is being written by someone else, so its wait could not be started. Undoes the write. */
export class KeepRemovingHeldError extends Error {
  readonly refusal = { status: 409 as const, body: { error: SOFTWARE_POLICY_CHANGED_MESSAGE, code: SOFTWARE_POLICY_CHANGED_CODE } };
  constructor() {
    super(SOFTWARE_POLICY_CHANGED_MESSAGE);
    this.name = 'KeepRemovingHeldError';
  }
}

/**
 * Runs a removal that turns keep removing on with `deferFinish`, in a
 * transaction of its own: a KeepRemovingHeldError of its `finish` undoes the
 * Deny, the flag, the queued removals and their audits, and is answered as a
 * refusal.
 */
export async function undoneWhenHeld<T>(
  work: () => Promise<T>,
): Promise<T | { ok: false; reason: 'keep_removing_refused'; refusal: KeepRemovingHeldError['refusal'] }> {
  try {
    return await withDbTransactionAndItsCommitWork(work);
  } catch (error) {
    if (error instanceof KeepRemovingHeldError) return { ok: false, reason: 'keep_removing_refused', refusal: error.refusal };
    throw error;
  }
}

/** Thrown inside the keep-removing savepoint when the list changed under the flag write. */
class PolicyChangedDuringWriteError extends Error {
  constructor() {
    super(SOFTWARE_POLICY_CHANGED_MESSAGE);
    this.name = 'PolicyChangedDuringWriteError';
  }
}

type DeniedOutcome = Extract<Awaited<ReturnType<typeof writeInventoryDefaultLists>>, { target: unknown }>;
interface ArmedOutcome {
  policy: { id: string; name: string };
  changed: SoftwareTitleKey[];
  enforcementTurnedOn: boolean;
  generation: number;
  autoUninstallAlreadyOn: boolean;
}

/** The Deny write, then the flag on each title's rule. Runs inside the caller's savepoint. */
async function denyAndArm(
  params: KeepRemovingParams,
  titles: SoftwareTitleKey[],
  notReady: ListAnswersNotReady | null,
): Promise<{ refusal: KeepRemovingOutcome } | { denied: DeniedOutcome; armed: ArmedOutcome }> {
  const denied = await writeInventoryDefaultLists({
    auth: params.auth,
    orgId: params.orgId,
    action: 'deny',
    titles,
    actorUserId: params.actorUserId,
    actor: params.actor ?? 'user',
    refuseForeignConfigLink: params.actor === 'ai',
    audit: params.audit,
    confirm: params.confirm,
    // Never to `denied` of an allowlist in place of the Blocklist: the flag and the
    // enforcement below are the Blocklist's. Refused before anything is written.
    denial: 'keep_removing',
    notReady,
  });
  if ('refusal' in denied) {
    return { refusal: { ok: false, status: denied.refusal.status as 400 | 403 | 409 | 500 | 503, body: denied.refusal.body } };
  }
  if (!denied.target) return { refusal: { ok: false, status: 500, body: { error: 'The Default Blocklist was not written' } } };
  const target = denied.target;

  const armed: ArmedOutcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        id: softwarePolicies.id,
        name: softwarePolicies.name,
        rules: softwarePolicies.rules,
        enforceMode: softwarePolicies.enforceMode,
        remediationOptions: softwarePolicies.remediationOptions,
        approvalGeneration: softwarePolicies.approvalGeneration,
      })
      .from(softwarePolicies)
      .where(eq(softwarePolicies.id, target.id))
      // As lockDefaultBlocklist, for a list that the Deny has just created too.
      .for('update');
    if (!row) throw new Error('The Default Blocklist disappeared during the write');
    const plan = planRuleFlags(row.rules, titles, true);
    const enforcementTurnedOn = row.enforceMode !== true;
    // The list the check judged is locked since. One saved under this name after it (there was
    // none to lock) is judged here.
    if (enforcementTurnedOn && (readSoftwarePolicyAutoUninstall(row.remediationOptions) || otherFlaggedTitles(row.rules, titles).length > 0)) {
      throw new PolicyChangedDuringWriteError();
    }
    let generation = row.approvalGeneration;
    if (plan.changed.length > 0 || enforcementTurnedOn) {
      const [updated] = await tx
        .update(softwarePolicies)
        .set({
          rules: plan.rules as unknown as SoftwarePolicyRulesDefinition,
          enforceMode: true,
          updatedAt: new Date(),
          approvalGeneration: bumpApprovalGeneration(softwarePolicies.approvalGeneration),
        })
        // Compare-and-set on the generation of the row just judged (#8959 W4a).
        .where(and(eq(softwarePolicies.id, row.id), eq(softwarePolicies.approvalGeneration, row.approvalGeneration)))
        .returning({ approvalGeneration: softwarePolicies.approvalGeneration });
      if (!updated) throw new PolicyChangedDuringWriteError();
      generation = updated.approvalGeneration;
    }
    return {
      policy: { id: row.id, name: row.name },
      changed: plan.changed,
      enforcementTurnedOn,
      generation,
      autoUninstallAlreadyOn: readSoftwarePolicyAutoUninstall(row.remediationOptions),
    };
  });
  // With `deferFinish` after the commands are locked; see `finish`.
  if (!params.deferFinish && !(await startWaitsWithoutWaiting(target.id, denied.gainedDeviceIds))) throw new KeepRemovingHeldError();
  return { denied, armed };
}

export async function keepRemovingTitles(params: KeepRemovingParams): Promise<KeepRemovingOutcome> {
  const titles = distinctTitles(params.titles);
  const refusal = keepRemovingTitleRefusal(titles);
  if (refusal) return { ok: false, ...refusal };

  // Before the first lock: whether every running server knows `denied`.
  const notReady = await checkKeepRemovingListAnswers(params.orgId, titles);

  // The lock first: the allowlist check below and the write after it judge
  // the same lists. Re-entrant for writeInventoryDefaultLists, which takes it
  // again in its own savepoint.
  const prechecked = await db.transaction(async (tx) => {
    // Lock order as the default-list writer: the organization's advisory
    // lock, then the list row.
    await takeDefaultListsLock(tx, params.orgId);
    const blocklist = await lockDefaultBlocklist(tx, params.orgId);
    const enforcementOff = !!blocklist && blocklist.enforceMode !== true;
    return {
      approved: await titlesOnDefaultAllowlist(params.orgId, titles),
      // Turning enforcement on for a list whose automatic uninstall is already
      // on would arm removal of EVERY title on it, not just these.
      armsWholeList: enforcementOff && readSoftwarePolicyAutoUninstall(blocklist.remediationOptions),
      before: blocklist,
      // Switching Enforce off is how a person pauses the titles already set to
      // be removed. Turning it on for these titles would start those again.
      armsOthers: enforcementOff ? otherFlaggedTitles(blocklist.rules, titles) : [],
    };
  });
  if (prechecked.armsWholeList) {
    return {
      ok: false,
      status: 409,
      body: {
        error: 'The Default Blocklist has automatic uninstall on with enforcement off. Turning on keep removing would remove every application on it. Edit the list in the policy editor instead.',
        code: ERROR_CODES.KEEP_REMOVING_WOULD_ARM_LIST,
      },
    };
  }
  if (prechecked.armsOthers.length > 0) {
    return {
      ok: false,
      status: 409,
      body: {
        error: 'Enforcement is off on the Default Blocklist, and other applications on it are set to be removed. Turning on keep removing would start removing them too. Edit the list in the policy editor instead.',
        code: ERROR_CODES.KEEP_REMOVING_WOULD_ARM_LIST,
        titles: prechecked.armsOthers.slice(0, MAX_NAMED_TITLES),
      },
    };
  }
  const approved = prechecked.approved;
  if (approved.length > 0) {
    return {
      ok: false,
      status: 409,
      body: {
        error: 'This application is approved on a default software list of the organization. Clear it first, then turn on keep removing.',
        code: ERROR_CODES.KEEP_REMOVING_APPROVED,
        titles: approved,
      },
    };
  }

  // The Deny write and the flag write commit together or not at all: both run
  // in one savepoint, and a flag write that finds the list changed under it
  // throws inside it, so the catch below (outside the savepoint) undoes both.
  let step: { refusal: KeepRemovingOutcome } | { denied: DeniedOutcome; armed: ArmedOutcome };
  // Sent once the write can no longer be undone.
  const events: RouteAuditInput[] = [];
  try {
    step = await withDbTransaction(() => denyAndArm({ ...params, audit: (event) => { events.push(event); } }, titles, notReady));
  } catch (error) {
    if (error instanceof KeepRemovingHeldError) return { ok: false, ...error.refusal };
    if (error instanceof PolicyChangedDuringWriteError) {
      return { ok: false, status: 409, body: { error: SOFTWARE_POLICY_CHANGED_MESSAGE, code: SOFTWARE_POLICY_CHANGED_CODE } };
    }
    throw error;
  }
  if ('refusal' in step) return step.refusal;
  const { denied, armed } = step;

  const startsRemoving = newlyArmedTitles(prechecked.before, titles).length > 0;
  const finish = async (alreadyRestarted: number): Promise<{ devicesRestarted: number; warning?: string }> => {
    if (params.deferFinish && !(await startWaitsWithoutWaiting(armed.policy.id, denied.gainedDeviceIds))) throw new KeepRemovingHeldError();
    for (const event of events) params.audit(event);
    const restarted = alreadyRestarted + (startsRemoving ? await restartGivenUpDevices(armed.policy.id) : 0);
    await writeAudits(params, armed.policy, armed.changed.length > 0 || restarted === 0 ? armed.changed : titles, true, {
      ...(armed.enforcementTurnedOn ? { enforcementTurnedOn: true } : {}),
      ...(restarted > 0 ? { devicesRestarted: restarted } : {}),
    });
    // Last: a queued check cannot be taken back.
    const warning = armed.changed.length > 0 || armed.enforcementTurnedOn
      ? await queueComplianceCheck(armed.policy.id, armed.generation)
      : undefined;
    return { devicesRestarted: restarted, ...(warning ? { warning } : {}) };
  };
  const { devicesRestarted, warning } = params.deferFinish ? { devicesRestarted: 0, warning: undefined } : await finish(0);

  const changedIds = new Set(armed.changed.map((title) => titleKeyIdentity(title)));
  const extras: Record<string, unknown> = {};
  if (denied.overrides.length > 0) extras.overrides = denied.overrides;
  return {
    ok: true,
    result: {
      policyId: armed.policy.id,
      created: denied.created,
      titles: titles.map((title) => ({
        ...title,
        outcome: changedIds.has(titleKeyIdentity(title)) ? 'changed' as const : 'unchanged' as const,
      })),
      enforcementTurnedOn: armed.enforcementTurnedOn,
      autoUninstallAlreadyOn: armed.autoUninstallAlreadyOn,
      ...(devicesRestarted > 0 ? { devicesRestarted } : {}),
      ...(warning ? { warning } : {}),
    },
    extras,
    ...(params.deferFinish ? { finish } : {}),
  };
}

export async function stopRemovingTitles(params: KeepRemovingParams): Promise<KeepRemovingOutcome> {
  const titles = distinctTitles(params.titles);

  const cleared = await db.transaction(async (tx) => {
    await takeDefaultListsLock(tx, params.orgId);
    const [row] = await tx
      .select({
        id: softwarePolicies.id,
        name: softwarePolicies.name,
        rules: softwarePolicies.rules,
        remediationOptions: softwarePolicies.remediationOptions,
        approvalGeneration: softwarePolicies.approvalGeneration,
      })
      .from(softwarePolicies)
      .where(and(
        eq(softwarePolicies.orgId, params.orgId),
        eq(softwarePolicies.name, DEFAULT_BLOCKLIST_NAME),
        eq(softwarePolicies.mode, 'blocklist'),
        isNull(softwarePolicies.managedByLinkId),
      ))
      .orderBy(asc(softwarePolicies.createdAt), asc(softwarePolicies.id))
      .limit(1)
      // Not FOR UPDATE: the cancel below waits for status rows (settlePolicyForce).
      .for('no key update');
    if (!row) return null;
    const plan = planRuleFlags(row.rules, titles, false);
    let generation = row.approvalGeneration;
    if (plan.changed.length > 0) {
      const [updated] = await tx
        .update(softwarePolicies)
        .set({
          rules: plan.rules as unknown as SoftwarePolicyRulesDefinition,
          updatedAt: new Date(),
          approvalGeneration: bumpApprovalGeneration(softwarePolicies.approvalGeneration),
        })
        .where(eq(softwarePolicies.id, row.id))
        .returning({ approvalGeneration: softwarePolicies.approvalGeneration });
      generation = updated?.approvalGeneration ?? generation;
    }
    return {
      policy: { id: row.id, name: row.name },
      changed: plan.changed,
      generation,
      autoUninstallAlreadyOn: readSoftwarePolicyAutoUninstall(row.remediationOptions),
    };
  });

  if (!cleared) {
    return {
      ok: true,
      result: {
        policyId: null,
        created: false,
        titles: titles.map((title) => ({ ...title, outcome: 'unchanged' as const })),
        autoUninstallAlreadyOn: false,
        cancelled: 0,
      },
      extras: {},
    };
  }

  // Every requested title, flagged or not: nothing queued by this list for
  // them should still run after the person said stop.
  const cancelled = await cancelAutomaticPolicyUninstalls({
    orgId: params.orgId,
    policyId: cleared.policy.id,
    names: titles.map((title) => title.name),
    reason: STOP_REMOVING_CANCEL_REASON,
  });

  // Audited per title whose flag was cleared; a stop that only cancelled
  // queued uninstalls (the flag was already off) is audited for every title.
  const auditedTitles = cleared.changed.length > 0 || cancelled === 0 ? cleared.changed : titles;
  await writeAudits(params, cleared.policy, auditedTitles, false, cancelled > 0 ? { cancelled } : {});
  const warning = cleared.changed.length > 0 ? await queueComplianceCheck(cleared.policy.id, cleared.generation) : undefined;

  const changedIds = new Set(cleared.changed.map((title) => titleKeyIdentity(title)));
  return {
    ok: true,
    result: {
      policyId: cleared.policy.id,
      created: false,
      titles: titles.map((title) => ({
        ...title,
        outcome: changedIds.has(titleKeyIdentity(title)) ? 'changed' as const : 'unchanged' as const,
      })),
      autoUninstallAlreadyOn: cleared.autoUninstallAlreadyOn,
      cancelled,
      ...(warning ? { warning } : {}),
    },
    extras: {},
  };
}

export interface KeepRemovingRuleRef {
  name: string;
  vendor: string | null;
  /** The name is a pattern, so no title key names this rule; it is edited in the policy editor. */
  wildcard: boolean;
}

export interface RulesStillKeepRemoving {
  /** Rules that uninstall the title when it is found. */
  removing: KeepRemovingRuleRef[];
  /** The flag is set, but the list is not active or not enforced, so the rule uninstalls nothing now. */
  notEnforced: KeepRemovingRuleRef[];
}

/**
 * The list's rules that still carry the keep removing flag and reach this
 * title (#14640). Stop removing clears only the rule with the title's exact
 * name and vendor, while the workers also match a rule with no vendor and a
 * wildcard rule. Whether a rule uninstalls anything is the workers' own gate
 * (`evaluateRuleArming`). A title given without a vendor is compared by name
 * alone. A protected title is never uninstalled, whatever rule matches it.
 */
export async function rulesStillKeepRemoving(
  orgId: string,
  policyId: string,
  title: SoftwareTitleKey,
): Promise<RulesStillKeepRemoving> {
  const found: RulesStillKeepRemoving = { removing: [], notEnforced: [] };
  if (isProtectedSoftwareTitle(title.name)) return found;
  const [policy] = await db
    .select({
      rules: softwarePolicies.rules,
      mode: softwarePolicies.mode,
      isActive: softwarePolicies.isActive,
      enforceMode: softwarePolicies.enforceMode,
      remediationOptions: softwarePolicies.remediationOptions,
    })
    .from(softwarePolicies)
    .where(and(eq(softwarePolicies.id, policyId), eq(softwarePolicies.orgId, orgId)))
    .limit(1);
  if (!policy) return found;
  for (const rule of readRules(policy.rules).software) {
    if (rule.autoRemove !== true || typeof rule.name !== 'string') continue;
    const vendor = typeof rule.vendor === 'string' && rule.vendor !== '' ? rule.vendor : null;
    // Any version: a rule limited to some versions still keeps removing those.
    const pattern = {
      ...rule, minVersion: undefined, maxVersion: undefined, vendor: title.vendor ? vendor ?? undefined : undefined,
    } as unknown as SoftwarePolicyRuleDefinition;
    if (!matchesSoftwareRule({ name: title.name, vendor: title.vendor, version: null, catalogId: null }, pattern)) continue;
    const armed = evaluateRuleArming(policy, { name: rule.name, autoRemove: true }).armed;
    (armed ? found.removing : found.notEnforced)
      .push({ name: rule.name, vendor, wildcard: rule.name.includes('*') && rule.literalName !== true });
  }
  return found;
}
