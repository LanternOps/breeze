/**
 * `manage_software_inventory` (full-control W12, #6782): the AI twin of
 * /software-inventory.
 *
 *  - `list` / `names` / `devices` (t1): software seen across the fleet (with
 *    its allow/block badge), a name search, and the devices that have one
 *    package. The route's own queries (services/softwareInventoryPolicy.ts),
 *    site-filtered; refused to a session bound to exact devices.
 *  - `approve` / `deny` / `clear` (supervised): add to, or remove from, the
 *    org's REST-managed `Default Allowlist` / `Default Blocklist`. With an
 *    enforcing default policy these change what auto-uninstall acts on (plan
 *    fact 5). The tool refuses to adopt a same-named default configuration
 *    policy that carries other settings (quorum QW7), records the acting user
 *    only when it is a `users` row (W12-D3, QW4), and refuses site- or
 *    device-restricted sessions (REST parity: `canMutateOrgWideGovernance`).
 *
 *  - `remove_preview` (t1, devices.execute) / `remove` / `stop_removal`
 *    (supervised, devices.execute + MFA; #8959 W7): the AI twin of
 *    POST /software-inventory/remove/preview, /remove and /removals/stop
 *    (routes/softwareInventoryRemoval.ts), calling the same services. `remove`
 *    takes ONE organization, ONE title and the exact device ids the preview
 *    returned; its approval pins all of them (pinnedEffectPolicy.ts), and the
 *    service runs only those ids, never more. `keepRemoving` also arms the
 *    title on the org's default list that decides the devices (devices.write and organization-wide
 *    governance, as POST /keep-removing). `stop_removal` stops the title's
 *    running removals in the organization; it does not turn keep removing off.
 *    `remove` is AGENT_HUMAN_ONLY_ACTIONS (#14640): a person asks for it.
 *
 *  - `keep_removing_off` (supervised, devices.write + devices.execute + MFA;
 *    #14640): the AI twin of POST /software-inventory/stop-removing ("Stop
 *    removing" on the Titles list), calling the same service. It clears the
 *    title's keep removing flag on the org's default lists and cancels their
 *    queued automatic uninstalls of it; the title stays blocked. Also
 *    AGENT_HUMAN_ONLY_ACTIONS.
 *
 * Approve records that a title may stay: permitted on the active default
 * allowlist, in `approved` of the active default blocklist, and off its own
 * denials on both. It creates no link or assignment, and a default blocklist only
 * when there is no default list (#15430). Deny puts it on the default blocklist
 * and in `denied` of the default allowlist, or there alone where that list
 * decides; clear removes it from both (#7947). No partner-wide row is ever written
 * (W12-D9): partner-wide allowlists stay with `manage_software_policy`.
 */
import { withDbTransactionIfHeld } from '../db';
import { approvalFactorEnum } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { isAutomationPrincipal } from '../middleware/principalKind';
import type { RouteAuditInput } from './auditEvents';
import type { AiTool } from './aiTools';
import type { ToolExecutionContext } from './toolExecutionContext';
import { ERROR_CODES, type SoftwareListConfirm } from '@breeze/shared';
import { normalizeTitleKey } from '@breeze/shared/validators';
import { aiQueueCommandForExecution } from './aiDispatch';
import { mfaGatedToolError } from './aiToolMfaGate';
import { commandAuditDetails } from './commandAudit';
import { CommandTypes } from './commandTypes';
import { DEFAULT_ALLOWLIST_NAME, DEFAULT_BLOCKLIST_NAME } from './softwareInventoryDefaultLists';
import { keepRemovingTitles, rulesStillKeepRemoving, stopRemovingTitles, undoneWhenHeld } from './softwareKeepRemoving';
import { isProtectedSoftwareTitle, PROTECTED_SOFTWARE_TITLE_MESSAGE } from './softwareProtectedTitles';
import { buildRemovalPreview } from './softwareRemoval/preview';
import { createRemovalRuns, type KeepRemovingStep, type QueueFn } from './softwareRemoval/run';
import { resolveRemovalScope } from './softwareRemoval/scope';
import { listRemovalRuns, stopRemovalRuns } from './softwareRemoval/stop';
import { managedOrgRefusal } from './unassignedPool/protectedOrg';
import { SOFTWARE_DENY_OTHER_VENDORS, SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED } from './softwareInventoryDenial';
import { SOFTWARE_DEFAULT_LIST_OFF, SOFTWARE_MANAGED_BY_POLICY } from './softwareInventoryDefaultLists';
import { SOFTWARE_LIST_ANSWERS_NOT_READY } from './softwareListAnswersReady';
import { SOFTWARE_POLICY_WOULD_NOT_APPLY } from './softwarePolicyCoverage';
import { SOFTWARE_POLICY_CHANGED_CODE } from './softwarePolicyRemovalArming';
import {
  approveInventorySoftware, clearInventorySoftware, denyInventorySoftware, listInventory, listInventoryDevices,
  searchInventoryNames,
} from './softwareInventoryPolicy';
import { SOFTWARE_INVENTORY_ACTIONS } from './aiToolSchemasSoftware';
import { resolveWritableToolOrgId } from './aiToolWriteOrg';
import {
  auditToolWrite, bounded, clampLimit, clampOffset, deviceBoundDenied, httpResult, jsonError, notFound, orgWideWriteDenied, requireFields, str,
  thrown, verifiedUserIdOrNull,
} from './aiToolsSoftwareShared';

/** The refusals of approve and deny that go to the model with their code and details. */
const EXPLAINED_REFUSALS: ReadonlySet<string> = new Set([
  SOFTWARE_POLICY_WOULD_NOT_APPLY, SOFTWARE_DEFAULT_LIST_OFF, SOFTWARE_LIST_ANSWERS_NOT_READY,
  SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED, SOFTWARE_DENY_OTHER_VENDORS, ERROR_CODES.SOFTWARE_TITLE_REQUIRED, SOFTWARE_MANAGED_BY_POLICY,
  SOFTWARE_POLICY_CHANGED_CODE,
]);

const ASK_THE_PERSON = 'Tell the person what it changes. If they agree, repeat the same call with';
/**
 * The service's sentence is for the page, and may hold names that people or
 * devices gave. The model gets what to do next from here, as `message`, without
 * names: those are in the fields beside it. They and every `error` of this tool
 * are fenced as untrusted data (aiToolOutput.ts).
 */
const MODEL_GUIDANCE: Record<string, string> = {
  [SOFTWARE_POLICY_WOULD_NOT_APPLY]:
    'The default list would apply to no device of this organization: each device follows one software policy, and the policies in "winners" win. '
    + 'If "sameMode" is true and the winner has a name, the title belongs on that policy in Software Policies; otherwise the assignment of the winning configuration policy has to be changed or removed first.',
  [SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED]:
    `This would change which software policy decides devices, or start stored removals ("takeover"). ${ASK_THE_PERSON} `
    + 'confirm.takeover set to confirmCode; it is approved again, by a person.',
  [SOFTWARE_DENY_OTHER_VENDORS]:
    `An entry without a vendor also denies the applications in "titles". ${ASK_THE_PERSON} `
    + 'confirm.otherVendors set to confirmCode, or name the vendor; it is approved again, by a person.',
  [SOFTWARE_LIST_ANSWERS_NOT_READY]:
    'Breeze is being updated, and this answer can be stored only when every server has the new version. Tell the person, and do not repeat the call before a few minutes have passed.',
  [ERROR_CODES.SOFTWARE_TITLE_REQUIRED]: 'Another rule on the Default Allowlist ("rule") requires this application. A person has to remove or narrow it first.',
  [SOFTWARE_MANAGED_BY_POLICY]: 'Breeze installs this application on devices of this organization, by a configuration policy ("configPolicyName", when the person may see it). '
    + 'A person has to change the security agents setting of that policy first.',
};
const forModel = (body: Record<string, unknown>): Record<string, unknown> => {
  const message = typeof body.code === 'string' ? MODEL_GUIDANCE[body.code] : undefined;
  return message ? { ...body, error: 'Nothing was saved.', message } : body;
};

/** A person's own decision on the approval that released this call. A policy, a plan or a reviewer is none. */
const PERSON_DECISIONS: ReadonlySet<string> = new Set(approvalFactorEnum.enumValues);

/**
 * The codes of the questions in the tool's input. The model can send any, so
 * they count only when this call is the release of an approval that a person
 * decided, which pinned them (effectDigest.ts), and never for an agent or a flow.
 */
function confirmOf(
  input: Record<string, unknown>, auth: AuthContext, context: ToolExecutionContext | undefined,
): { confirm?: SoftwareListConfirm } | { refused: string } {
  const confirm = input.confirm as SoftwareListConfirm | undefined;
  if (!confirm?.takeover && !confirm?.otherVendors) return {};
  const decidedVia = context?.actionIntentId ? context.releaseDecision?.decidedVia : null;
  if (isAutomationPrincipal(auth) || !decidedVia || !PERSON_DECISIONS.has(decidedVia)) {
    return { refused: jsonError('A confirmation is accepted only from an approval by a person. Nothing was saved.', 'ACCESS_DENIED') };
  }
  return { confirm };
}


type Action = (typeof SOFTWARE_INVENTORY_ACTIONS)[number];
const TOOL = 'manage_software_inventory';

/** The site axis the route's readers apply (`perms.allowedSiteIds`); the exact-device axis is refused before. */
function readScope(auth: AuthContext): { allowedSiteIds?: string[] } | undefined {
  return auth.allowedSiteIds !== undefined ? { allowedSiteIds: [...auth.allowedSiteIds] } : undefined;
}

/** The route's wording (routes/softwareInventoryRemoval.ts). */
const OUTSIDE_SITES_MESSAGE = 'One or more devices are outside the sites you can manage';

/** A removal service's refusal: its own code when it has one (SOFTWARE_POLICY_CHANGED and the like), else the HTTP class. */
function serviceRefusal(status: number, body: Record<string, unknown>): string {
  return typeof body.code === 'string' && typeof body.error === 'string' ? bounded(forModel(body)) : httpResult({ status, body });
}

/**
 * remove_preview / remove / stop_removal (#8959 W7). Each resolves ONE organization (the one its approval is
 * filed in and, for remove, pinned to) and hands the caller's site ceiling to the removal services, which own
 * every site, organization, protected-title and skip rule.
 */
async function handleRemoval(
  action: 'remove_preview' | 'remove' | 'stop_removal', input: Record<string, unknown>, auth: AuthContext, context?: ToolExecutionContext,
): Promise<string> {
  // The services apply the site axis only; a session bound to exact devices gets no removal.
  const deviceBound = deviceBoundDenied(auth, 'Software removal');
  if (deviceBound) return deviceBound;
  const missing = requireFields(input, action === 'remove' ? ['orgId', 'softwareName', 'deviceIds'] : ['softwareName'], action);
  if (missing) return missing;
  const softwareName = String(input.softwareName);
  const vendor = str(input.vendor);
  const title = { name: softwareName, ...(vendor ? { vendor } : {}) };
  const resolved = resolveWritableToolOrgId(auth, str(input.orgId));
  if (resolved.error || !resolved.orgId) return jsonError(resolved.error ?? 'orgId is required', 'VALIDATION_ERROR');
  const orgId = resolved.orgId;
  const allowedSiteIds = auth.allowedSiteIds !== undefined ? [...auth.allowedSiteIds] : null;
  const scope = resolveRemovalScope(auth, { allowedSiteIds: allowedSiteIds ?? undefined }, orgId);
  if ('error' in scope) return jsonError(scope.error, 'ACCESS_DENIED');

  if (action === 'remove_preview') {
    return bounded(await buildRemovalPreview({ scope, title, orgId }));
  }

  // The run and every command record who asked for them; the AI lane refuses an unattributed dispatch.
  if (!auth.aiOrigin) return jsonError('This removal has no AI session to record it against', 'ACCESS_DENIED');
  const actorUserId = await verifiedUserIdOrNull(auth);
  if (!actorUserId) return jsonError('A removal must be requested by a person', 'ACCESS_DENIED');
  const audit = (event: RouteAuditInput) => auditToolWrite(auth, {
    orgId: event.orgId ?? orgId, action: event.action, resourceType: event.resourceType,
    ...(event.resourceId ? { resourceId: event.resourceId } : {}),
    ...(event.resourceName ? { resourceName: event.resourceName } : {}),
    ...(event.details ? { details: event.details } : {}),
  });

  if (action === 'stop_removal') {
    const runIds = (await listRemovalRuns({ auth, allowedSiteIds, orgId, title, status: 'running' }))
      .filter((r) => r.status === 'running')
      .map((r) => r.id);
    if (runIds.length === 0) return bounded({ runs: [], message: `No removal of ${softwareName} is running in this organization` });
    const stopped = await stopRemovalRuns({ auth, allowedSiteIds, runIds, userId: actorUserId });
    if (!stopped.ok) {
      return stopped.reason === 'not_found'
        ? jsonError('Removal not found', ERROR_CODES.SOFTWARE_REMOVAL_RUN_NOT_FOUND)
        : jsonError(OUTSIDE_SITES_MESSAGE, ERROR_CODES.SOFTWARE_REMOVAL_OUTSIDE_SITES);
    }
    for (const r of stopped.runs) {
      audit({
        orgId: r.orgId, action: 'software_inventory.remove.stop', resourceType: 'software_removal_run',
        resourceId: r.runId, resourceName: r.softwareName,
        details: { runId: r.runId, softwareName: r.softwareName, cancelled: r.cancelled, stopped: r.stopped },
      });
    }
    return bounded({ runs: stopped.runs.map((r) => ({ runId: r.runId, cancelled: r.cancelled, stopped: r.stopped })) });
  }

  // remove. The Breeze agent and Breeze Assist are never removed: the route's refusal, before any read or write.
  if (isProtectedSoftwareTitle(softwareName)) {
    return jsonError(PROTECTED_SOFTWARE_TITLE_MESSAGE, ERROR_CODES.SOFTWARE_REMOVAL_PROTECTED_TITLE);
  }
  const ids = Array.isArray(input.deviceIds) ? input.deviceIds : [];
  if (ids.length === 0 || ids.some((id) => typeof id !== 'string')) {
    return jsonError('deviceIds must list at least one device id', 'VALIDATION_ERROR');
  }
  // The approved set, as the approval pinned it. The service reads only these ids and never adds one.
  const deviceIds = [...new Set(ids as string[])].sort();

  // Keep removing writes the org's default lists: what POST /remove asks for on top of its own gate.
  // devices.write is required by the guardrails (inputConditionalExtraPermissions) for the requester,
  // the approver and the release alike.
  let keepRemoving: KeepRemovingStep | undefined;
  if (input.keepRemoving === true) {
    const denied = orgWideWriteDenied(auth, 'Keep removing (the default software blocklist)');
    if (denied) return denied;
    const managed = await managedOrgRefusal(orgId);
    if (managed) return jsonError(managed.error, managed.code);
    const answered = confirmOf(input, auth, context);
    if ('refused' in answered) return answered.refused;
    keepRemoving = async () => {
      const outcome = await keepRemovingTitles({
        auth, orgId, titles: [{ name: softwareName, vendor: vendor ?? null }], actorUserId, actor: 'ai', audit, deferFinish: true,
        confirm: answered.confirm,
      });
      if (!outcome.ok) return outcome;
      if (!outcome.result.policyId) return { ok: false, status: 500, body: { error: 'The default list was not written' } };
      return { ok: true, policyId: outcome.result.policyId, notes: { ...outcome.result, ...outcome.extras }, finish: outcome.finish };
    };
  }

  const queue: QueueFn = (deviceId, type, payload, options) =>
    aiQueueCommandForExecution(auth, TOOL, deviceId, type, payload, options);
  const remove = () => createRemovalRuns({
    scope, title, deviceIds, userId: actorUserId, queue, ...(keepRemoving ? { keepRemoving } : {}),
  });
  const result = keepRemoving ? await undoneWhenHeld(remove) : await remove();
  if (!result.ok) {
    if (result.reason === 'keep_removing_refused') return serviceRefusal(result.refusal.status, result.refusal.body);
    return result.reason === 'outside_sites'
      ? jsonError(OUTSIDE_SITES_MESSAGE, ERROR_CODES.SOFTWARE_REMOVAL_OUTSIDE_SITES)
      : jsonError('None of the selected devices still has this application', ERROR_CODES.SOFTWARE_REMOVAL_NOTHING_TO_REMOVE);
  }

  for (const r of result.runs) {
    audit({
      orgId: r.orgId, action: 'software_inventory.remove', resourceType: 'software_removal_run',
      resourceId: r.runId, resourceName: softwareName,
      details: {
        softwareName, vendor: vendor ?? null, requested: r.requested, queued: r.queued, skipped: r.skippedByReason,
        failed: r.failed, replacedWaiting: r.replaced, keepRemoving: input.keepRemoving === true, runId: r.runId,
      },
    });
    for (const command of r.commands) {
      audit({
        orgId: r.orgId, action: 'device.software.uninstall.queue', resourceType: 'device',
        resourceId: command.deviceId, resourceName: command.hostname,
        details: {
          ...commandAuditDetails(command.commandId, CommandTypes.SOFTWARE_UNINSTALL, command.payload),
          softwareName, softwareVersion: command.version, removalRunId: r.runId,
        },
      });
    }
  }
  const runs = result.runs.map((r) => ({ runId: r.runId, orgId: r.orgId, queued: r.queued, skipped: r.skipped, failed: r.failed, replaced: r.replaced }));
  const failed = runs.reduce((n, r) => n + r.failed, 0);
  if (failed > 0 && runs.every((r) => r.queued === 0)) {
    // Every uninstall was refused (the AI remote-tools policy, the command queue): the run records each reason.
    return bounded({
      error: `No uninstall could be queued on any of the ${failed} device(s); each device's reason is on the removal run`,
      code: 'FAILED',
      runs,
    });
  }
  return bounded({
    runs,
    dropped: result.dropped,
    ...(result.keepRemoving ? { keepRemoving: result.keepRemoving } : {}),
  });
}

/**
 * keep_removing_off (#14640), after the shared governance, organization and managed-organization checks. The answer
 * never says off, or never on, while a rule on a default list still has keep removing set for the title.
 */
async function turnKeepRemovingOff(params: {
  auth: AuthContext; orgId: string; softwareName: string; vendor: string | undefined;
  actorUserId: string | null; audit: (event: RouteAuditInput) => void;
}): Promise<string> {
  const { auth, orgId, actorUserId, audit } = params;
  if (!actorUserId) return jsonError('Keep removing must be turned off by a person', 'ACCESS_DENIED');
  // Trimmed, as the route's schema does.
  const title = normalizeTitleKey({ name: params.softwareName, vendor: params.vendor });
  if (!title.name) return jsonError('softwareName is required for keep_removing_off', 'VALIDATION_ERROR');
  // Its own savepoint, as for approve / deny / clear: a failure undoes the flag and the cancels together.
  const { outcome, still } = await withDbTransactionIfHeld(async () => {
    const result = await stopRemovingTitles({ auth, orgId, titles: [title], actorUserId, actor: 'ai', audit });
    const policyId = result.ok ? result.result.policyId : null;
    return {
      outcome: result,
      still: policyId ? await rulesStillKeepRemoving(orgId, policyId, title) : { removing: [], notEnforced: [] },
    };
  });
  if (!outcome.ok) return serviceRefusal(outcome.status, outcome.body);
  const { policyId, lists, titles, autoUninstallAlreadyOn, autoUninstallLists, warning } = outcome.result;
  const cancelled = outcome.result.cancelled ?? 0;
  const turnedOff = titles.some((entry) => entry.outcome === 'changed');

  // Names and vendors come from devices and from stored rules, so `message` holds none: it points to the fields below,
  // which are fenced as untrusted data (aiToolOutput.ts).
  const parts: string[] = [];
  const others = [...still.removing, ...still.notEnforced];
  // A list's name is not the title's: it is one of the two default lists (or the Default Blocklist, unnamed).
  const named = (names: readonly string[]) => {
    const distinct = [...new Set(names)].sort();
    return distinct.length > 1 ? 'default lists' : distinct[0] ?? 'Default Blocklist';
  };
  const listOf = (rules: ReadonlyArray<{ policyName?: string }>) => named(rules.map((rule) => rule.policyName ?? 'Default Blocklist'));
  if (others.length > 0) {
    parts.push(turnedOff ? 'Keep removing was turned off on this application\'s own rule.' : 'Nothing was turned off for this application.');
    if (still.removing.length > 0) {
      parts.push(`It is still removed by the rules in stillKeepsRemoving on the ${listOf(still.removing)}.`);
    }
    if (still.notEnforced.length > 0) {
      const where = listOf(still.notEnforced);
      parts.push(`The rules in keepRemovingNotEnforced still have keep removing set for it, but the ${where} ${where === 'default lists' ? 'are' : 'is'} not active or not enforced, so they remove nothing now.`);
    }
    if (others.some((rule) => !rule.wildcard)) parts.push('To turn off a rule listed there, repeat with exactly its name and vendor.');
    if (others.some((rule) => rule.wildcard)) parts.push('A rule with * in its name is changed in the policy editor.');
  } else if (turnedOff) {
    parts.push(lists
      ? `Keep removing is off for this application; it stays denied on the ${named(lists)}.`
      : 'Keep removing is off for this application; it stays on the Default Blocklist.');
  } else {
    parts.push(`This application, with ${title.vendor ? 'this vendor' : 'no vendor given'}, had no keep removing on a default list of this organization.`);
  }
  parts.push(cancelled > 0
    ? `${cancelled} queued automatic ${cancelled === 1 ? 'uninstall was' : 'uninstalls were'} cancelled; one a device has already started still finishes.`
    : 'No waiting automatic uninstall had to be cancelled; one a device has already started still finishes.');
  if (autoUninstallLists?.includes(DEFAULT_ALLOWLIST_NAME)) {
    parts.push('Auto-uninstall is on for the Default Allowlist, so while it is enforced every application it denies is still uninstalled when found, and if it allows only listed applications, every one it does not name.');
  }
  if (autoUninstallAlreadyOn && (!autoUninstallLists || autoUninstallLists.includes(DEFAULT_BLOCKLIST_NAME))) {
    parts.push('Auto-uninstall is on for the Default Blocklist, so while it is enforced every application on it is still uninstalled when found.');
  }
  return bounded({
    policyId, ...(lists ? { lists } : {}), turnedOff, cancelled, softwareName: title.name, vendor: title.vendor ?? null, message: parts.join(' '),
    ...(still.removing.length > 0 ? { stillKeepsRemoving: still.removing } : {}),
    ...(still.notEnforced.length > 0 ? { keepRemovingNotEnforced: still.notEnforced } : {}),
    ...(warning ? { warning } : {}),
  });
}

export function registerSoftwareInventoryTools(aiTools: Map<string, AiTool>): void {
  aiTools.set(TOOL, {
    tier: 1,
    domain: 'patching',
    searchHint: 'software seen across the fleet; approve or block an application for an organization',
    definition: {
      name: TOOL,
      description: 'Fleet software: list, names, devices with softwareName; approve, deny, clear (default allow/blocklist; clear ends keep removing); keep_removing_off (ends it, stays blocked); remove_preview, remove (previewed deviceIds), stop_removal (unfinished removals, not keep removing). Writes need approval.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: [...SOFTWARE_INVENTORY_ACTIONS], description: 'The action to perform' },
          orgId: { type: 'string', description: 'Organization UUID (required for remove, and for writes in partner scope)' },
          search: { type: 'string', description: 'list: name filter' },
          vendor: { type: 'string', description: 'list/devices filter; approve/deny/clear/keep_removing_off: vendor of softwareName' },
          softwareName: { type: 'string', description: 'every action but list and names: exact software name' },
          deviceIds: { type: 'array', items: { type: 'string' }, description: 'remove: the device UUIDs from remove_preview (1 to 500); the approval is for exactly these' },
          keepRemoving: { type: 'boolean', description: 'remove: also deny the title on the default list with automatic removal, so it is removed whenever found again' },
          confirm: {
            type: 'object',
            properties: { takeover: { type: 'string' }, otherVendors: { type: 'string' } },
            additionalProperties: false,
            description: 'deny, remove with keepRemoving: the confirmCode of a question this tool returned, once the person agreed',
          },
          query: { type: 'string', description: 'names: search text' },
          sortBy: { type: 'string', enum: ['name', 'vendor', 'deviceCount', 'lastSeen'], description: 'list sort' },
          sortOrder: { type: 'string', enum: ['asc', 'desc'], description: 'list sort order' },
          limit: { type: 'number', description: 'Max rows (default 50, max 200)' },
          offset: { type: 'number', description: 'Rows to skip' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    // remove: every approved id passes the central org + site + exact-device gate before the handler runs.
    deviceArgs: ['deviceIds'],
    handler: async (input, auth, context) => {
      const action = input.action as Action;
      if (!SOFTWARE_INVENTORY_ACTIONS.includes(action)) return jsonError(`Unknown action: ${String(action)}`);
      const mfa = mfaGatedToolError(TOOL, action, auth);
      if (mfa) return mfa;

      // Outside the try: a removal that fails part-way must throw, so the call's transaction rolls back its run,
      // targets and queued commands (the route's 500), rather than commit them behind an error answer.
      if (action === 'remove_preview' || action === 'remove' || action === 'stop_removal') {
        return handleRemoval(action, input, auth, context);
      }
      try {
        if (action === 'list' || action === 'names' || action === 'devices') {
          // The readers apply the site axis only; a session bound to exact devices gets no fleet-wide inventory.
          const deviceBound = deviceBoundDenied(auth, 'The fleet software inventory');
          if (deviceBound) return deviceBound;
          const orgId = str(input.orgId);
          if (orgId && !auth.canAccessOrg(orgId)) return notFound('Organization');
          const scope = readScope(auth);
          const limit = clampLimit(input.limit, 50, action === 'names' ? 50 : 200);
          if (action === 'list') {
            return bounded(await listInventory({
              auth, perms: scope, orgId,
              search: str(input.search), vendor: str(input.vendor),
              sortBy: (input.sortBy as 'name' | 'vendor' | 'deviceCount' | 'lastSeen' | undefined) ?? 'deviceCount',
              sortOrder: (input.sortOrder as 'asc' | 'desc' | undefined) ?? 'desc',
              limit, offset: clampOffset(input.offset),
            }));
          }
          if (action === 'names') {
            const missing = requireFields(input, ['query'], action);
            if (missing) return missing;
            return bounded(await searchInventoryNames({ auth, perms: scope, orgId, q: String(input.query).trim(), limit }));
          }
          const missing = requireFields(input, ['softwareName'], action);
          if (missing) return missing;
          return bounded(await listInventoryDevices({
            auth, perms: scope, orgId, softwareName: String(input.softwareName), vendor: str(input.vendor),
            limit, offset: clampOffset(input.offset),
          }));
        }

        // approve / deny / clear / keep_removing_off
        const denied = orgWideWriteDenied(auth, 'The default software allowlist and blocklist');
        if (denied) return denied;
        const missing = requireFields(input, ['softwareName'], action);
        if (missing) return missing;
        const resolved = resolveWritableToolOrgId(auth, str(input.orgId));
        if (resolved.error || !resolved.orgId) return jsonError(resolved.error ?? 'orgId is required', 'VALIDATION_ERROR');
        const orgId = resolved.orgId;
        // Neither Breeze-managed org (holding, Quick Support) takes a write.
        const managedRefusal = await managedOrgRefusal(orgId);
        if (managedRefusal) return jsonError(managedRefusal.error, managedRefusal.code);
        const softwareName = String(input.softwareName);
        const vendor = str(input.vendor);
        const actorUserId = await verifiedUserIdOrNull(auth);
        const audit = (event: RouteAuditInput) => auditToolWrite(auth, {
          orgId, action: event.action, resourceType: event.resourceType,
          ...(event.resourceId ? { resourceId: event.resourceId } : {}),
          ...(event.resourceName ? { resourceName: event.resourceName } : {}),
          ...(event.details ? { details: event.details } : {}),
        });
        if (action === 'keep_removing_off') {
          return await turnKeepRemovingOff({ auth, orgId, softwareName, vendor, actorUserId, audit });
        }
        const params = { auth, orgId, softwareName, vendor, actorUserId, audit, actor: 'ai' as const, refuseForeignConfigLink: true };
        const answered = action === 'deny' ? confirmOf(input, auth, context) : {};
        if ('refused' in answered) return answered.refused;
        // Its own savepoint (the catch below is outside it): a database failure inside the tool call's transaction
        // would otherwise abort it, and the caught answer would fail when that transaction ends.
        const result = await withDbTransactionIfHeld(() => (action === 'approve'
          ? approveInventorySoftware(params)
          : action === 'deny'
            ? denyInventorySoftware({ ...params, confirm: answered.confirm })
            : clearInventorySoftware(params)));
        // #9635: keep the refusal's structure (which policy wins, same mode or
        // not; which list is switched off) so the model can explain it instead
        // of a bare CONFLICT.
        const body = result.body as { code?: unknown } | null;
        if (result.status === 409 && typeof body?.code === 'string' && EXPLAINED_REFUSALS.has(body.code)) {
          return bounded(forModel(result.body));
        }
        return httpResult(result);
      } catch (error) {
        return thrown(TOOL, error);
      }
    },
  });
}
