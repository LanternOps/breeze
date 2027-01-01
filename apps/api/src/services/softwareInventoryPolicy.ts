/**
 * The quick approve / deny / clear software-policy writes behind
 * routes/softwareInventory.ts, shared with the AI software tools. Moved from
 * the route (after its middleware, the canMutateOrgWideGovernance gate, MFA,
 * org resolution and the holding-org check) so both callers run the same
 * code. Writes return `{ status, body }` — exactly what the route sends. The
 * inventory reads live in softwareInventoryReads.ts and are re-exported here.
 *
 * The writes are always org-scoped: `orgId` is a concrete org resolved by
 * resolveOrgId, so they never create or modify a partner-wide (org_id NULL)
 * software policy.
 */
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { and, eq, sql } from 'drizzle-orm';
import type { SoftwareApproveFacts, SoftwareListConfirm, SoftwareTitleApproval, SoftwareTitleBulkAction, SoftwareTitleKey } from '@breeze/shared/types';
import { db, withDbTransaction } from '../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
} from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import {
  assertConfigPolicyCodeInEffectAllowed,
  codeAuthorityForToolCaller,
  ConfigPolicyCodeAuthoringError,
  permissionsForToolCaller,
  type ConfigPolicyCodeAuthority,
} from './configPolicyCodeAuthoring';
import type { RouteAuditInput } from './auditEvents';
import { captureException } from './sentry';
import { readApproveFacts, readReachBeforeApprove } from './softwareApproveFacts';
import { aiCallerArmRemovalRefusal, aiCallerDevicesExecuteRefusal } from './softwarePolicyAuthorization';
import { emptyAllowlistRefusal, SOFTWARE_POLICY_CHANGED_CODE, SOFTWARE_POLICY_CHANGED_MESSAGE } from './softwarePolicyRemovalArming';
import { recordSoftwarePolicyAudit } from './softwarePolicyService';
import { cancelAutomaticUninstallsOfPolicies } from './softwarePolicyUninstallCancel';
import type { SoftwarePolicyCompetitor } from './softwarePolicyCoverage';
import {
  applyDefaultListChange,
  DEFAULT_BLOCKLIST_CONFIG_NAME,
  DEFAULT_BLOCKLIST_NAME,
  previewDefaultListChange,
  type DefaultListRow,
  type DefaultListTitleResult,
} from './softwareInventoryDefaultLists';
import {
  assertWrittenAsJudged, denialCanInstall, DenialManagedByWriteError, DenialStateChangedError, DenialStoppedError, judgeDenial,
  lockAllowlistConfiguration, lockJudgedConfiguration, startWaits,
  type DenialAction, type JudgedDenial,
} from './softwareInventoryDenial';
import { listAnswersNotReady, type ListAnswersNotReady } from './softwareListAnswersReady';
import { managedTitlesInOrg } from './softwareManagedTitles';
import { defaultListLinkSoftwareChange, softwarePolicyChangeInForce, type AutomaticSoftwareChange } from './configPolicyAutomaticSoftwareChange';
import { defaultListLinkBringsExecutableRules, softwarePolicyExecutableRulesInForce } from './configPolicyExecutableRules';
import {
  aiCallerPamManagePolicyRefusal,
  EXECUTABLE_RULES_MFA_REQUIRED_MESSAGE,
} from './softwarePolicyExecutableRulesAuthorization';
import { assertPamAuthority, PamLinkWriteError, policyEffectivelyCarriesPamLink } from './configPolicyPamLink';
import { policyWithParentLinks } from './configPolicyLinksInEffect';
import {
  checkAddArming,
  policyArmsGatedFeature,
  policyArmsPersonOnlyFeature,
} from '../routes/configurationPolicies/assignmentGates';

export * from './softwareInventoryReads';

// ============================================
// Org resolution
// ============================================

export type ResolveOrgIdResult =
  | { orgId: string }
  | { error: string; status: 400 | 403 };

export function resolveOrgId(auth: AuthContext, requestedOrgId?: string): ResolveOrgIdResult {
  if (requestedOrgId) {
    const accessibleOrgIds = auth.accessibleOrgIds ?? [];
    if (auth.orgId) {
      if (requestedOrgId !== auth.orgId) {
        return { error: 'Access to this organization denied', status: 403 };
      }
      return { orgId: requestedOrgId };
    }
    if (!accessibleOrgIds.includes(requestedOrgId)) {
      return { error: 'Access to this organization denied', status: 403 };
    }
    return { orgId: requestedOrgId };
  }

  if (auth.orgId) return { orgId: auth.orgId };
  if (Array.isArray(auth.accessibleOrgIds) && auth.accessibleOrgIds.length === 1) {
    const single = auth.accessibleOrgIds[0];
    if (single) return { orgId: single };
  }
  return { error: 'Organization context required', status: 400 };
}

// ============================================
// Config Policy Auto-Link Helper
// ============================================

/** The org's named default config policy, exactly as ensureDefaultConfigPolicyLink finds it. */
async function findDefaultConfigPolicy(orgId: string, configPolicyName: string) {
  const [configPolicy] = await db
    .select()
    .from(configurationPolicies)
    .where(
      and(
        eq(configurationPolicies.orgId, orgId),
        eq(configurationPolicies.name, configPolicyName),
        eq(configurationPolicies.status, 'active')
      )
    )
    .limit(1);
  return configPolicy;
}

/** Who the re-link is for: judged only when the write would put something gated into effect. */
export type DefaultListCaller = {
  auth: AuthContext;
  /** The write is the assistant's. */
  viaAssistant: boolean;
};

export async function ensureDefaultConfigPolicyLink(
  orgId: string,
  softwarePolicyId: string,
  configPolicyName: string,
  userId: string | null,
  caller: DefaultListCaller,
): Promise<void> {
  // Find or create the named config policy for this org
  let configPolicy = await findDefaultConfigPolicy(orgId, configPolicyName);

  // The policy is found by name, and this flow assigns it to the whole
  // organization. One that runs a script, a command or a software deployment
  // (its own links or its parent's) is never put into effect from here: that
  // needs a person with the authority to author the code. One that carries
  // PAM settings (its own or its parent's) is put into effect only for a
  // person with pam.manage_policy and MFA (PamLinkWriteError otherwise).
  if (configPolicy) await assertContentAllowed(configPolicy.id, caller);

  if (!configPolicy) {
    [configPolicy] = await db
      .insert(configurationPolicies)
      .values({
        orgId,
        name: configPolicyName,
        description: 'Auto-created for default software policy',
        status: 'active',
        createdBy: userId,
      })
      .returning();
  }

  if (!configPolicy) throw new Error('The default configuration policy was not created');
  const policy = configPolicy;
  const configPolicyId = policy.id;

  // The link and the assignment are written, then judged on what the write
  // did, inside one savepoint so a refusal rolls both back. (A Deny runs this
  // whole function in its own savepoint, so a refusal rolls back the rule and a
  // config policy created above with them.) The unique
  // conflicts make "was missing" atomic, so an unassign or unlink that lands
  // after the caller's pre-write check (inventoryRelinkRefusal) is still
  // caught here.
  await withDbTransaction(async () => {
    // Upsert the software_policy feature link. A row comes back only when the
    // link is new or now names this list.
    const linkWritten = await db
      .insert(configPolicyFeatureLinks)
      .values({
        configPolicyId,
        featureType: 'software_policy',
        featurePolicyId: softwarePolicyId,
      })
      .onConflictDoUpdate({
        target: [configPolicyFeatureLinks.configPolicyId, configPolicyFeatureLinks.featureType],
        set: {
          featurePolicyId: softwarePolicyId,
          updatedAt: new Date(),
        },
        setWhere: sql`${configPolicyFeatureLinks.featurePolicyId} IS DISTINCT FROM ${softwarePolicyId}`,
      })
      .returning({ id: configPolicyFeatureLinks.id });

    // Ensure an org-level assignment exists. A row comes back only when it was missing.
    const assignmentWritten = await db
      .insert(configPolicyAssignments)
      .values({
        configPolicyId,
        level: 'organization',
        targetId: orgId,
        priority: 0,
        assignedBy: userId,
      })
      .onConflictDoNothing()
      .returning({ id: configPolicyAssignments.id });

    if (linkWritten.length === 0 && assignmentWritten.length === 0) return;

    if (await softwarePolicyExecutableRulesInForce(softwarePolicyId)) {
      assertRelinkAuthority(await codeAuthorityForToolCaller(caller.auth));
    }
    const softwareChange = await softwarePolicyChangeInForce(softwarePolicyId);
    if (softwareChange) assertRelinkSoftwareChangeAuthority(await codeAuthorityForToolCaller(caller.auth), softwareChange);

    // A new org-level assignment puts everything the policy carries into effect
    // across the organization. The software_policy link alone changes none of
    // its other settings, so an assignment already in place is not judged.
    if (assignmentWritten.length > 0) await assertAssignmentAllowed(policy, caller);
  });
}

async function assertContentAllowed(configPolicyId: string, caller: DefaultListCaller): Promise<void> {
  if (await policyEffectivelyCarriesPamLink(configPolicyId)) assertPamAuthority(await codeAuthorityForToolCaller(caller.auth));
  await assertConfigPolicyCodeInEffectAllowed(db, configPolicyId, null);
}

/**
 * The checks of ensureDefaultConfigPolicyLink on what the default config policy
 * carries, before anything is written or asked: a person is never asked about a
 * change that they may not make.
 */
async function assertLinkWillBeAllowed(orgId: string, configPolicyName: string, caller: DefaultListCaller): Promise<void> {
  const policy = await findDefaultConfigPolicy(orgId, configPolicyName);
  if (!policy) return;
  await assertContentAllowed(policy.id, caller);
  const [assigned] = await db
    .select({ id: configPolicyAssignments.id })
    .from(configPolicyAssignments)
    .where(and(
      eq(configPolicyAssignments.configPolicyId, policy.id),
      eq(configPolicyAssignments.level, 'organization'),
      eq(configPolicyAssignments.targetId, orgId),
    ))
    .limit(1);
  if (!assigned) await assertAssignmentAllowed(policy, caller);
}

/** The re-link newly assigned a policy the assignment checks refuse for this caller. */
export class DefaultListAssignmentRefusedError extends Error {
  readonly body: { error: string; code?: string };

  constructor(readonly status: 403 | 409, refusal: Record<string, unknown>) {
    const error = `${INVENTORY_ASSIGNMENT_MESSAGE} ${String(refusal.error)}`;
    super(error);
    this.name = 'DefaultListAssignmentRefusedError';
    this.body = { error, ...(typeof refusal.code === 'string' ? { code: refusal.code } : {}) };
  }
}

export const INVENTORY_ASSIGNMENT_MESSAGE =
  'This assigns the organization\'s default software configuration policy to the whole organization.';

/**
 * The checks the assignment routes run when an assignment is added, over the
 * policy's links in effect (own or inherited), for the person behind the call.
 * The assistant is refused the features it never assigns, as in its own
 * assignment tool.
 */
async function assertAssignmentAllowed(
  policy: { id: string; parentPolicyId?: string | null },
  caller: DefaultListCaller,
): Promise<void> {
  const loaded = await policyWithParentLinks(db, policy);
  if (!(await policyArmsGatedFeature(loaded))) return;
  const permissions = caller.viaAssistant && policyArmsPersonOnlyFeature(loaded)
    ? undefined
    : await permissionsForToolCaller(caller.auth);
  const gate = await checkAddArming(caller.auth, permissions, loaded);
  if (!gate.ok) throw new DefaultListAssignmentRefusedError(gate.status, gate.body);
}

type RelinkRefusalCode = 'PAM_MANAGE_POLICY_REQUIRED' | 'ARM_REMOVE_EXECUTE_DENIED' | 'DEVICES_EXECUTE_REQUIRED' | 'MFA_REQUIRED';

/**
 * The re-link brought the list's executable rules, or its automatic
 * uninstalls, into force for a person without the authority.
 */
export class DefaultListRelinkRefusedError extends Error {
  readonly status = 403 as const;
  readonly body: { error: string; code: RelinkRefusalCode };

  constructor(error: string, code: RelinkRefusalCode) {
    super(error);
    this.name = 'DefaultListRelinkRefusedError';
    this.body = { error, code };
  }
}

/** pam.manage_policy and MFA, as aiCallerPamManagePolicyRefusal judges them; an agent or flow run is refused. */
function assertRelinkAuthority(authority: ConfigPolicyCodeAuthority | null): void {
  if (!authority || authority.automationRun || authority.pamManagePolicy !== true) {
    throw new DefaultListRelinkRefusedError(INVENTORY_EXECUTABLE_RULES_MESSAGE, 'PAM_MANAGE_POLICY_REQUIRED');
  }
  if (authority.mfaSatisfied !== true) {
    throw new DefaultListRelinkRefusedError(EXECUTABLE_RULES_MFA_REQUIRED_MESSAGE, 'MFA_REQUIRED');
  }
}

/** devices.execute and MFA, as aiCallerDevicesExecuteRefusal judges them; an agent or flow run is refused. */
function assertRelinkSoftwareChangeAuthority(authority: ConfigPolicyCodeAuthority | null, change: AutomaticSoftwareChange): void {
  if (!authority || authority.automationRun || authority.devicesExecute !== true) {
    const { error, code } = INVENTORY_SOFTWARE_CHANGE_REFUSALS[change];
    throw new DefaultListRelinkRefusedError(error, code);
  }
  if (authority.mfaSatisfied !== true) throw new DefaultListRelinkRefusedError('MFA required', 'MFA_REQUIRED');
}

export const INVENTORY_SOFTWARE_CHANGE_REFUSALS = {
  uninstall: {
    code: 'ARM_REMOVE_EXECUTE_DENIED',
    error: 'This re-links the organization\'s default software list, which uninstalls software automatically from every device '
      + 'in the organization. That requires the devices.execute permission.',
  },
  install: {
    code: 'DEVICES_EXECUTE_REQUIRED',
    error: 'This re-links the organization\'s default software list, which installs software automatically on every device '
      + 'in the organization. That requires the devices.execute permission.',
  },
} as const satisfies Record<AutomaticSoftwareChange, { code: RelinkRefusalCode; error: string }>;

export const INVENTORY_EXECUTABLE_RULES_MESSAGE =
  'This re-links the organization\'s default software list, whose executable allow/deny rules decide elevation '
  + 'requests on every device in the organization. That requires the pam.manage_policy permission.';

/**
 * Deny re-creates the default list's link and org-level assignment.
 * When that brings the list's executable rules back into force, the person
 * needs pam.manage_policy and MFA; when it brings a list that uninstalls or
 * installs software by itself back, devices.execute and MFA. Checked before any write, so a refused
 * person saves nothing; ensureDefaultConfigPolicyLink judges again from what
 * its write did, which a concurrent unassign or unlink cannot slip past.
 */
async function inventoryRelinkRefusal(
  auth: AuthContext,
  orgId: string,
  mode: 'allowlist' | 'blocklist',
): Promise<InventoryPolicyResult | null> {
  const policyName = mode === 'allowlist' ? 'Default Allowlist' : 'Default Blocklist';
  const configName = `${policyName} Config`;
  if (await defaultListLinkBringsExecutableRules(orgId, mode, policyName, configName)) {
    const refusal = await aiCallerPamManagePolicyRefusal(auth, INVENTORY_EXECUTABLE_RULES_MESSAGE);
    if (refusal) return { status: 403, body: refusal };
  }
  const softwareChange = await defaultListLinkSoftwareChange(orgId, mode, policyName, configName);
  if (softwareChange) {
    const refusal = await aiCallerDevicesExecuteRefusal(auth, INVENTORY_SOFTWARE_CHANGE_REFUSALS[softwareChange]);
    if (refusal) return { status: 403, body: refusal };
  }
  return null;
}

export const FOREIGN_DEFAULT_CONFIG_LINK_ERROR =
  'The org\'s default allow/blocklist configuration policy carries other settings; change it in the web app';

/**
 * True when the org's named default config policy (the one
 * ensureDefaultConfigPolicyLink would reuse) carries anything besides the one
 * `software_policy` link this flow manages, or its software_policy link points
 * at a policy other than `softwarePolicyId` (null = the default software policy
 * does not exist yet, so any existing link is foreign). Absent config policy =
 * nothing foreign.
 */
async function defaultConfigPolicyHasForeignLinks(
  orgId: string,
  configPolicyName: string,
  softwarePolicyId: string | null,
): Promise<boolean> {
  const configPolicy = await findDefaultConfigPolicy(orgId, configPolicyName);
  if (!configPolicy) return false;
  const links = await db
    .select({
      featureType: configPolicyFeatureLinks.featureType,
      featurePolicyId: configPolicyFeatureLinks.featurePolicyId,
    })
    .from(configPolicyFeatureLinks)
    .where(eq(configPolicyFeatureLinks.configPolicyId, configPolicy.id));
  return links.some((link) =>
    link.featureType !== 'software_policy' || link.featurePolicyId !== softwarePolicyId,
  );
}

// ============================================
// Quick approve / deny / clear
// ============================================

export type InventoryPolicyResult = {
  status: ContentfulStatusCode;
  body: Record<string, unknown>;
};

type InventoryPolicyWriteParams = {
  auth: AuthContext;
  /** Resolved by resolveOrgId and already checked against the holding org. */
  orgId: string;
  softwareName: string;
  vendor?: string;
  /**
   * The acting user: stamped as createdBy / assignedBy and as the
   * software_policy_audit actor_id (a users FK). The route passes
   * `auth.user.id`; an AI caller passes the user it acts for.
   */
  actorUserId: string | null;
  /** software_policy_audit.actor; default 'user' (the REST value). */
  actor?: 'user' | 'ai';
  audit: (event: RouteAuditInput) => void;
};

type InventoryListWriteParams = InventoryPolicyWriteParams & {
  /**
   * Refuse (409, nothing written) when the org's default allow/blocklist
   * config policy already carries settings this flow does not manage. Default
   * false (the route passes nothing).
   */
  refuseForeignConfigLink?: boolean;
};

/**
 * The approve / deny success answer. `approval` (Approve only) is `allowed`:
 * every stored approval is on a list (#15443). `taken_off_blocklist` is the
 * answer of the version before, which the page still reads. `uninstallsCancelled` says how many queued automatic uninstalls that ended;
 * `stillCoveredBy` names the other denials of the active default lists that
 * still cover the title, and whether each uninstalls it now. The rest of an
 * Approve's answer is SoftwareApproveFacts, each field only when it has
 * something to say. `overrides` (Deny, only when non-empty) names the software
 * policies a newly created org default now wins devices from, e.g. a
 * partner-wide policy (#9635), so the caller can say so.
 */
function listWriteSuccess(
  outcome: Exclude<DefaultListWriteOutcome, { refusal: InventoryPolicyResult }>,
  policyId: string,
): InventoryPolicyResult {
  const { created, overrides, uninstallsCancelled } = outcome;
  const body: Record<string, unknown> = { success: true, policyId };
  if (outcome.action === 'approve') {
    body.approval = 'allowed' satisfies SoftwareTitleApproval;
    if (uninstallsCancelled > 0) body.uninstallsCancelled = uninstallsCancelled;
    const stillCoveredBy = outcome.results[0]?.stillCoveredBy;
    if (stillCoveredBy) body.stillCoveredBy = stillCoveredBy;
    Object.assign(body, outcome.facts);
  }
  if (overrides.length > 0) body.overrides = overrides;
  return { status: created ? 201 : 200, body };
}

/** The refusal behind an error of ensureDefaultConfigPolicyLink; null for a fault. */
function linkRefusal(err: unknown): InventoryPolicyResult | null {
  if (
    err instanceof PamLinkWriteError
    || err instanceof DefaultListRelinkRefusedError
    || err instanceof DefaultListAssignmentRefusedError
    || err instanceof ConfigPolicyCodeAuthoringError
  ) {
    return { status: err.status, body: { ...err.body } };
  }
  return null;
}

/** A statement of the link failed. Thrown, so that the transaction around the write undoes the rule too. */
class DefaultLinkFailedError extends Error {
  constructor(cause: unknown) {
    super('The default list could not be linked', { cause });
    this.name = 'DefaultLinkFailedError';
  }
}

const DEFAULT_LINK_FAILED_MESSAGE =
  'The organization\'s default configuration policy could not be linked to the list, so nothing was saved. Try again.';

/** Who the default-list write is for, and how it answers. */
type DefaultListWriteParams = Omit<InventoryListWriteParams, 'softwareName' | 'vendor'> & {
  action: SoftwareTitleBulkAction;
  titles: SoftwareTitleKey[];
  /** Shared by every audit row of one bulk request (OD-6); omitted for a row action. With it, a Deny skips a title that it may not write. */
  batchId?: string;
  /** Deny: the questions the person answered yes. Read after every permission check. */
  confirm?: SoftwareListConfirm;
  /**
   * Deny: what is asked about. `keep_removing` when the caller arms the titles on
   * the list that comes back (`target`) in the same transaction. Default 'deny'.
   */
  denial?: DenialAction;
  /** The answer of checkKeepRemovingListAnswers, from a caller that takes a lock before this. Otherwise it is asked here. */
  notReady?: ListAnswersNotReady | null;
};

/**
 * The first check of the running servers, before any lock: the refusal, or null
 * when they are ready or nothing would be filled. `onAllowlist`: the Deny goes to
 * `denied` of an allowlist as things stand. A caller with a lock asked before it
 * (`notReady`), and only the second is read here.
 */
async function firstCheck(
  params: Pick<DefaultListWriteParams, 'orgId' | 'action' | 'titles' | 'notReady' | 'denial'>, managed?: ManagedTitles,
): Promise<{ notReady: ListAnswersNotReady | null; onAllowlist: boolean }> {
  const { orgId, action, titles } = params;
  if (action === 'clear') return { notReady: null, onAllowlist: false };
  const { fills, onAllowlist, arms } = await previewDefaultListChange({ orgId, action, titles, managed });
  if (params.notReady !== undefined) return { notReady: params.notReady, onAllowlist };
  return { notReady: fills || (params.denial === 'keep_removing' && arms) ? await listAnswersNotReady() : null, onAllowlist };
}

/**
 * firstCheck for "keep removing", which takes the organization's lock before it
 * writes the Deny. Also asked when `denied` holds the title already and gets only
 * the flag, or the list only enforcement: an older server enforces the list and
 * does not read `denied`.
 */
export async function checkKeepRemovingListAnswers(orgId: string, titles: SoftwareTitleKey[]): Promise<ListAnswersNotReady | null> {
  return (await firstCheck({ orgId, action: 'deny', titles, denial: 'keep_removing' })).notReady;
}

const DENY_LIST = {
  mode: 'blocklist', policyName: DEFAULT_BLOCKLIST_NAME, configName: DEFAULT_BLOCKLIST_CONFIG_NAME,
} as const;

/** The outcome of a default-list write, before it is turned into an answer. */
export type DefaultListWriteOutcome =
  | { refusal: InventoryPolicyResult }
  | {
    action: SoftwareTitleBulkAction;
    /** The list that holds the answer. Null for Clear, and for a Deny of which every title was skipped. */
    target: { id: string; name: string; mode: DefaultListRow['mode'] } | null;
    created: boolean;
    overrides: SoftwarePolicyCompetitor[];
    results: DefaultListTitleResult[];
    /** Deny, after a confirmed takeover: the devices whose wait before an automatic uninstall starts now. Done here, except for keep removing. */
    gainedDeviceIds: string[];
    /** A Deny on the Default Allowlist: the devices that this list decides, for a caller that goes on to change the list (assertWrittenAsJudged). */
    judgedAllowlist?: JudgedDenial['allowlist'];
    /** Clear / Approve: the queued automatic uninstalls of the titles it cancelled (#14794). */
    uninstallsCancelled: number;
    /** Approve: what the answer says beside the list. */
    facts?: SoftwareApproveFacts;
  };

/**
 * The shared body of Approve, Deny and Clear for one title or many: for Deny
 * the executable-rules check and one re-link of the list written to, for Deny
 * and Clear the removal-arming check, then the locked write
 * (services/softwareInventoryDefaultLists.ts) and one audit row per changed
 * title in software_policy_audit and in the audit log.
 *
 * A Deny is one unit (#15430): the rule, the link, the assignment and a policy
 * it creates are stored together or not at all. It runs in a transaction of its
 * own inside the request's, and whatever ends it is thrown there and turned into
 * the answer out here. When someone changed what it judged, it is judged once
 * more from the start, which brings the new question or the new refusal. When
 * the write itself would have Breeze install a title of the request, it is
 * judged again with that title as managed: refused, or in bulk skipped.
 *
 * A Deny that goes to `denied` of the Default Allowlist links nothing. It asks
 * for the same permissions in the same order, without those of a re-link.
 *
 * An Approve records its answer and does nothing else: no link and no
 * assignment is created, so no placement and no removal permission is asked.
 */
export async function writeInventoryDefaultLists(params: DefaultListWriteParams): Promise<DefaultListWriteOutcome> {
  if (params.action !== 'deny') return attemptDefaultListWrite(params);
  let managedByWrite: ManagedTitles = new Map();
  for (let attempt = 1; ;) {
    const events: RouteAuditInput[] = [];
    try {
      const outcome = await withDbTransaction(async () => {
        const written = await attemptDefaultListWrite({ ...params, audit: (event) => { events.push(event); } }, managedByWrite);
        if ('refusal' in written) throw new DenyRefusedError(written.refusal);
        return written;
      });
      for (const event of events) params.audit(event);
      return outcome;
    } catch (err) {
      if (err instanceof DenyRefusedError || err instanceof DenialStoppedError) return { refusal: err.refusal };
      // Each time at least one more title of the request, so this ends.
      if (err instanceof DenialManagedByWriteError) {
        managedByWrite = new Map([...managedByWrite, ...err.managed]);
        continue;
      }
      if (err instanceof DenialStateChangedError) {
        attempt += 1;
        managedByWrite = new Map();
        if (attempt <= DENY_ATTEMPTS) continue;
        return { refusal: { status: 409, body: { error: SOFTWARE_POLICY_CHANGED_MESSAGE, code: SOFTWARE_POLICY_CHANGED_CODE } } };
      }
      const refusal = linkRefusal(err);
      if (refusal) return { refusal };
      if (err instanceof DefaultLinkFailedError) {
        console.error(`[softwareInventory] Failed to link config policy ${DENY_LIST.configName}:`, err.cause);
        captureException(err.cause);
        return { refusal: { status: 503, body: { error: DEFAULT_LINK_FAILED_MESSAGE } } };
      }
      throw err;
    }
  }
}

const DENY_ATTEMPTS = 2;
type ManagedTitles = Awaited<ReturnType<typeof managedTitlesInOrg>>;

/** A refusal found after the first lock of a Deny. */
class DenyRefusedError extends Error {
  constructor(readonly refusal: InventoryPolicyResult) {
    super('The Deny was refused');
    this.name = 'DenyRefusedError';
  }
}

async function attemptDefaultListWrite(params: DefaultListWriteParams, managedByWrite: ManagedTitles = new Map()): Promise<DefaultListWriteOutcome> {
  const { orgId, action, actorUserId, audit } = params;
  const actor = params.actor ?? 'user';
  const linked = action === 'deny' ? DENY_LIST : null;
  const denial = params.denial ?? 'deny';
  const caller: DefaultListCaller = { auth: params.auth, viaAssistant: actor === 'ai' };
  let comesIntoForce = false;
  let judged: JudgedDenial | null = null;
  /** The question, held back until the write has shown which titles it brings under the management of Breeze. */
  let question = null as DenialStoppedError | null;

  const managed = linked ? new Map([...managedByWrite, ...await managedTitlesInOrg(orgId, params.titles)]) : undefined;
  const { notReady, onAllowlist } = await firstCheck(params, managed);

  // Asked of every Deny that would link the blocklist, before anything is read under a lock.
  if (linked && !onAllowlist) {
    const relinkRefusal = await inventoryRelinkRefusal(params.auth, orgId, linked.mode);
    if (relinkRefusal) return { refusal: relinkRefusal };
  }

  // Before the write locks a row: what decides a device is not what an Approve writes.
  const reachBefore = action === 'approve' ? await readReachBeforeApprove(params.auth, orgId) : null;

  const change = await db.transaction((tx) => applyDefaultListChange(tx, {
    orgId,
    action,
    titles: params.titles,
    actorUserId,
    managed,
    skipTitles: params.batchId !== undefined,
    notReady,
    onLocked: linked
      ? async (target, list) => {
        if (list === 'allowlist') {
          await lockAllowlistConfiguration(orgId, denial);
          return null;
        }
        comesIntoForce = await lockJudgedConfiguration(orgId, target?.id ?? null, denial);
        // Judged again on the locked rows: an edit that put the list's
        // executable rules in force after the first check (above) committed
        // before this lock, or waits on it until the re-link has been written.
        const lockedRefusal = await inventoryRelinkRefusal(params.auth, orgId, linked.mode);
        if (lockedRefusal) return { status: 403, body: lockedRefusal.body };
        if (
          params.refuseForeignConfigLink
          && await defaultConfigPolicyHasForeignLinks(orgId, linked.configName, target?.id ?? null)
        ) {
          return { status: 409, body: { error: FOREIGN_DEFAULT_CONFIG_LINK_ERROR } };
        }
        return null;
      }
      : undefined,
    // The Default Allowlist keeps a title while it uninstalls what it does not
    // permit, as in the policy editor.
    // On an enforced default list with automatic uninstall on, a title added to
    // the blocklist or taken off the allowlist is uninstalled from every device
    // the list governs, so the person needs devices.execute and MFA, as for the
    // same change in the policy editor. An agent or flow run is refused.
    onChange: async (changes) => {
      for (const { row, rules } of changes) {
        const emptyRefusal = emptyAllowlistRefusal(row, { rules });
        if (emptyRefusal) return { status: 400, body: emptyRefusal };
        const refusal = await aiCallerArmRemovalRefusal(params.auth, row, { rules });
        if (refusal) return { status: 403, body: refusal };
      }
      return null;
    },
    beforeWrite: linked
      ? async (list, titles, deniedOn) => {
        // The last permission, then the questions.
        if (comesIntoForce) await assertLinkWillBeAllowed(orgId, linked.configName, caller);
        try {
          judged = await judgeDenial({ orgId, action: denial, list, deniedOn, titles, comesIntoForce, confirm: params.confirm });
        } catch (err) {
          // Nobody is asked about a title that is refused or skipped after the yes.
          if (!(err instanceof DenialStoppedError) || !comesIntoForce || !(await denialCanInstall(orgId))) throw err;
          question = err;
          judged = { gainedDeviceIds: [], decidedBefore: null };
        }
      }
      : undefined,
  }));

  if ('refused' in change) return { refusal: change.refused };
  const { target, created, overrides, results, changedRows, activeListIds } = change.applied;

  // #8959 (owner ruling Q2): Clear ends keep removing with the rule, and the
  // blocklist's automatic uninstalls of the cleared titles that no agent has
  // claimed yet are cancelled, so nothing runs after the person undid the
  // decision. An Approve cancels them on every list it changed, so also on an
  // allowlist that removes what it does not name: an approved title is never
  // removed by a command a policy queued before the approval. A removal that a
  // person ordered goes on, and the answer counts it. Nothing is reinstalled.
  let uninstallsCancelled = 0;
  if (action === 'clear' || action === 'approve') {
    const ended = changedRows.flatMap((row) => {
      const names = results
        .filter((result) => result.outcome === 'succeeded' && (result.changedRows ?? []).includes(row.id)
          && (action === 'approve' || row.mode === 'blocklist' || (result.leftDenied ?? []).includes(row.id)))
        .map((result) => result.title.name);
      const reason = action === 'clear' ? `The application was cleared from the ${row.name}` : 'The application was approved';
      return names.length > 0 ? [{ row, policyId: row.id, names, reason }] : [];
    });
    // One call for all lists, so their commands and compliance rows are locked in one order.
    const counts = ended.length > 0 ? await cancelAutomaticUninstallsOfPolicies({ orgId }, ended) : [];
    for (const [index, { row, names: titleNames }] of ended.entries()) {
      const cancelled = counts[index]!;
      uninstallsCancelled += cancelled;
      if (cancelled > 0) {
        const details = { softwareNames: titleNames, cancelled, reason: `inventory_${action}`, ...(params.batchId ? { batchId: params.batchId } : {}) };
        await recordSoftwarePolicyAudit({
          orgId, policyId: row.id, action: 'inventory_uninstalls_cancelled', actor, actorId: actorUserId, details,
        });
        audit({
          orgId,
          action: 'software_policy.inventory_uninstalls_cancelled',
          resourceType: 'software_policy',
          resourceId: row.id,
          resourceName: row.name,
          details,
        });
      }
    }
  }

  // The list's link and its assignment, once per write, however many titles.
  // Where both are there already, they are locked and nothing is written.
  const answer = judged as JudgedDenial | null;
  if (linked && target && answer) {
    const denied = results.filter((result) => result.outcome !== 'skipped').map((result) => result.title);
    if (answer.allowlist) await assertWrittenAsJudged(orgId, denial, denied, answer);
    if (comesIntoForce) {
      try {
        await ensureDefaultConfigPolicyLink(orgId, target.id, linked.configName, actorUserId, caller);
      } catch (err) {
        throw linkRefusal(err) ? err : new DefaultLinkFailedError(err);
      }
      // The assignment also brought the other settings of the configuration policy into force.
      const installed = await managedTitlesInOrg(orgId, denied);
      if (installed.size > 0) throw new DenialManagedByWriteError(installed);
      if (question) throw question;
      await assertWrittenAsJudged(orgId, denial, denied, answer);
    }
    if (denial === 'deny') await startWaits(target.id, answer.gainedDeviceIds);
  }

  const batch = params.batchId ? { batchId: params.batchId } : {};
  /** The other default lists that the title changed, for its one audit row. */
  const otherLists = (result: DefaultListTitleResult) => changedRows
    .filter((row) => row.id !== target?.id && (result.changedRows ?? []).includes(row.id))
    .map(({ id, name, mode }) => ({ id, name, mode }));
  for (const result of results) {
    if (result.outcome !== 'succeeded') continue;
    const base = { softwareName: result.title.name, vendor: result.title.vendor };
    if (action !== 'clear' && target) {
      const details = {
        ...base,
        mode: target.mode,
        ...(action === 'approve' && target.mode === 'allowlist' && !result.alreadyRequired ? { permittedOnly: true } : {}),
        ...(created ? { created: true } : {}),
        ...(result.code === 'MOVED_FROM_OTHER_LIST' ? { movedFromOtherList: true } : {}),
        ...(otherLists(result).length > 0 ? { alsoChanged: otherLists(result) } : {}),
        ...batch,
      };
      await recordSoftwarePolicyAudit({
        orgId, policyId: target.id, action: `inventory_${action}`, actor, actorId: actorUserId, details,
      });
      audit({
        orgId,
        action: `software_policy.inventory_${action}`,
        resourceType: 'software_policy',
        resourceId: target.id,
        resourceName: target.name,
        details,
      });
      continue;
    }
    // Clear: one row per list the title left.
    for (const rowId of result.changedRows ?? []) {
      const row = changedRows.find((r) => r.id === rowId);
      if (!row) continue;
      const details = { ...base, mode: row.mode, ...batch };
      await recordSoftwarePolicyAudit({
        orgId, policyId: row.id, action: `inventory_${action}`, actor, actorId: actorUserId, details,
      });
      audit({
        orgId,
        action: `software_policy.inventory_${action}`,
        resourceType: 'software_policy',
        resourceId: row.id,
        resourceName: row.name,
        details,
      });
    }
  }

  const facts = reachBefore
    ? await readApproveFacts({ auth: params.auth, orgId, reachBefore, activeListIds: activeListIds ?? [], allowlisted: target !== null, results })
    : undefined;
  return {
    action, target, created, overrides, results, gainedDeviceIds: answer?.gainedDeviceIds ?? [], uninstallsCancelled,
    ...(answer?.allowlist ? { judgedAllowlist: answer.allowlist } : {}), ...(facts ? { facts } : {}),
  };
}

/** The row action's answer for Approve / Deny, unchanged by the shared write path. */
function listWriteAnswer(outcome: DefaultListWriteOutcome): InventoryPolicyResult {
  if ('refusal' in outcome) return outcome.refusal;
  const { target } = outcome;
  if (!target || outcome.action === 'clear') return { status: 500, body: { error: 'The default list was not written' } };
  return listWriteSuccess(outcome, target.id);
}

/**
 * POST /approve — record that the title may stay: permitted on the active
 * Default Allowlist, on `approved` of the active Default Blocklist (created when
 * there is no default list), and off every denial of its own on both. No link or
 * assignment is created and nothing is removed or installed. Refused (409) where
 * the default lists are switched off, or while an older server still runs.
 */
export async function approveInventorySoftware(params: InventoryListWriteParams): Promise<InventoryPolicyResult> {
  const outcome = await writeInventoryDefaultLists({
    ...params, action: 'approve', titles: [{ name: params.softwareName, vendor: params.vendor || null }],
  });
  return listWriteAnswer(outcome);
}

/**
 * POST /deny — block the title: Default Blocklist (find or create), `denied` of
 * the Default Allowlist, and the list in force for the organization, as one unit;
 * where the allowlist decides and the blocklist would not, `denied` alone. It
 * asks first (409 with a code, softwareInventoryDenial.ts) when that would change
 * which policy decides a device.
 */
export async function denyInventorySoftware(params: InventoryListWriteParams & { confirm?: SoftwareListConfirm }): Promise<InventoryPolicyResult> {
  const outcome = await writeInventoryDefaultLists({
    ...params, action: 'deny', titles: [{ name: params.softwareName, vendor: params.vendor || null }],
  });
  return listWriteAnswer(outcome);
}

/** POST /clear — remove the title from the org's Default Allowlist and Default Blocklist. */
export async function clearInventorySoftware(params: InventoryPolicyWriteParams): Promise<InventoryPolicyResult> {
  const outcome = await writeInventoryDefaultLists({
    ...params, action: 'clear', titles: [{ name: params.softwareName, vendor: params.vendor || null }],
  });
  if ('refusal' in outcome) return outcome.refusal;
  return {
    status: 200,
    body: {
      success: true,
      cleared: outcome.results.some((r) => r.outcome === 'succeeded'),
      uninstallsCancelled: outcome.uninstallsCancelled,
    },
  };
}
