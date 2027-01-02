/**
 * Delivery-time re-check of an automatic software policy uninstall.
 *
 * Such a command waits for an offline device up to the standard delivery window
 * (days, #14640), and nobody asked for it by name: its only authority is the
 * policy that queued it. Edits of the policy cancel what they disarm, but the
 * device can also move to another group, site or policy, or no longer have the
 * title. So the claim asks what the remediation worker asked, on live rows:
 * does this policy still win the device, and does it still remove this title?
 *
 * The command names the rule that made its finding. Only that rule sends it: it
 * must still be in the policy, armed, and match what is installed now. Another
 * rule that covers the title makes its own finding, with its own waiting time.
 * A command for a title that a strict allowlist does not name says so, and goes
 * only while no rule names the title. Either is judged on the copy it was made
 * for: another vendor's copy of the same name, which the policy may still
 * remove, does not send the uninstall of one that is allowed by now.
 *
 * A command from before commands named their rule is judged on the inventory of
 * now, by whichever armed rule covers the title.
 *
 * The version counts only where a rule limits the title to some versions; an
 * app that updated itself is otherwise still to be removed. If the answer is
 * no, the command is cancelled, which settles the compliance row, and the next
 * pass queues whatever still has to go.
 *
 * Then it asks for the waiting time (#15435), as the remediation job does: the
 * grace period and the denials of now, the policy's time in force on the
 * device, and the finding of the copy and version that is installed now, with
 * what the stored findings know about it, exactly as a pass would write it. A
 * title that no pass has found yet in this version (it came back, or updated
 * itself) starts its wait at that pass, so its command is cancelled, as is that
 * of any other title that has to wait again.
 *
 * The device's inventory may itself be old when it reconnects, so this is as
 * current as the last report.
 *
 * The claim asks once per policy, however many of its uninstalls wait
 * (`policyRemovalsOnDevice`): a maintenance window holds them after this check,
 * so it runs on every heartbeat of the window.
 *
 * Last, a title that a Security agents setting installs on the device by now is
 * left alone (#15438): one policy must not remove what another installs.
 *
 * Both claim legs can read the rows: the heartbeat claim runs in the agent's
 * organization context with the device organization's partner as current
 * partner, which admits partner-wide policies; the push leg is system scope.
 * Any other context would read a partner-wide policy as absent, so it holds the
 * row (throws) instead of cancelling it, as does a failed read.
 */
import { and, eq } from 'drizzle-orm';
import { db, getCurrentDbAccessContext, withDbTransaction } from '../db';
import { devices, organizations, softwareComplianceStatus, softwarePolicies } from '../db/schema';
import type {
  CommandRevalidationCancel, CommandRevalidationReader, CommandRevalidationResult, CommandRevalidationRow, PolicyRemovals,
} from './commandClaimEligibility';
import { resolveSoftwarePolicyForDevice } from './featureConfigResolver';
import { managedSoftwareOnDevices, nothingManaged } from './softwareManagedTitles';
import {
  armedRemovalCheck, evaluateSoftwarePolicyForDevice, matchArmedUninstallViolations, normalizeSoftwarePolicyRules,
  readRemovalRule, titleHasVersionRule, withLiveDenialStart, withStableViolationTimestamps, type RemovalRule,
} from './softwarePolicyService';
import { readRemovalGracePeriodHours } from './softwarePolicyRemovalArming';
import { dueForRemoval } from './softwareRemovalWait';
import { foldRuleName } from './softwareRuleNameMatch';
import { isAutomaticPolicyUninstall } from './softwareUninstallClaimHold';

const text = (value: unknown): string => (typeof value === 'string' ? value.trim().toLowerCase() : '');
/** A title's name, folded as the rule matcher compares names. */
const titleName = (value: unknown): string => (typeof value === 'string' ? foldRuleName(value.trim()) : '');

const NO_LONGER_APPLIES = {
  cancel: 'removal_no_longer_applies',
  detail: {},
  error: 'Uninstall cancelled: when the device was ready to receive it, its software policy no longer removed this application from the device, so nothing was sent.',
} as const satisfies CommandRevalidationCancel;

const WAITS_AGAIN = {
  ...NO_LONGER_APPLIES,
  error: 'Uninstall cancelled: when the device was ready to receive it, the waiting time of this application under its software policy was not over, so nothing was sent. It is uninstalled later if the policy still removes it then.',
} as const satisfies CommandRevalidationCancel;

const MANAGED_BY_BREEZE = {
  ...NO_LONGER_APPLIES,
  error: 'Uninstall cancelled: Breeze manages this application. A Security agents setting installs it on the device, so nothing was sent.',
} as const satisfies CommandRevalidationCancel;

/** With what a Security agents setting installs on the device. */
type RemovalsOnDevice = PolicyRemovals & { isManaged: PolicyRemovals['stillRemoves'] };

/** What the policy removes from the device now; null when it does not decide on the device, is inactive or is gone. */
async function readPolicyRemovals(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
  policyId: string,
): Promise<RemovalsOnDevice | null> {
  const context = getCurrentDbAccessContext();
  if (context?.scope !== 'system') {
    const [owner] = await reader
      .select({ partnerId: organizations.partnerId })
      .from(devices)
      .innerJoin(organizations, eq(organizations.id, devices.orgId))
      .where(eq(devices.id, row.deviceId))
      .limit(1);
    if (!owner?.partnerId || context?.currentPartnerId !== owner.partnerId) {
      throw new Error(`software_uninstall ${row.id}: the claim context cannot read the device partner's policies; not checking the policy`);
    }
  }
  // The resolver reads the ambient `db`, not `reader`, so it needs its own savepoint on the claim's
  // connection: a failed read then holds this row and does not fail the heartbeat.
  return withDbTransaction(async () => {
    if (await resolveSoftwarePolicyForDevice(row.deviceId) !== policyId) return null;
    const [policy] = await db.select().from(softwarePolicies).where(eq(softwarePolicies.id, policyId)).limit(1);
    if (!policy || policy.isActive !== true) return null;
    const rules = normalizeSoftwarePolicyRules(policy.rules);
    const { violations } = await evaluateSoftwarePolicyForDevice(policy, row.deviceId);
    const found = violations.filter((violation) => violation.type === 'unauthorized');
    const armed = matchArmedUninstallViolations(policy, rules, found);
    const ruleRemoves = armedRemovalCheck(policy, rules);

    const managed = (await managedSoftwareOnDevices([{ deviceId: row.deviceId, rows: found.flatMap(({ software }) => software ?? []) }]))
      .get(row.deviceId) ?? nothingManaged;

    const [status] = await db
      .select({
        violations: softwareComplianceStatus.violations,
        inForceSince: softwareComplianceStatus.inForceSince,
        outOfForceAt: softwareComplianceStatus.outOfForceAt,
      })
      .from(softwareComplianceStatus)
      .where(and(eq(softwareComplianceStatus.policyId, policyId), eq(softwareComplianceStatus.deviceId, row.deviceId)))
      .limit(1);
    const findings = withLiveDenialStart(policy, rules, withStableViolationTimestamps(found, status?.violations));
    const due = new Set(dueForRemoval(findings, {
      gracePeriodHours: readRemovalGracePeriodHours(policy.remediationOptions),
      inForceSince: status?.inForceSince ?? null,
    }, new Date()));

    type Uninstall = Parameters<PolicyRemovals['stillRemoves']>[0];
    const matcherOf = ({ name, version, vendor, catalogId, rule }: Uninstall) => {
      const anyVersion = !titleHasVersionRule(rules, { name });
      const isTitle = ({ software }: (typeof found)[number]) =>
        titleName(software?.name) === name && (anyVersion || text(software?.version) === version);
      const isCopy = (violation: (typeof found)[number]) => isTitle(violation)
        && (rule === undefined || (text(violation.software?.vendor) === vendor && text(violation.software?.catalogId) === catalogId));
      return { isTitle, isCopy };
    };
    return {
      isManaged: (uninstall) => found.some((violation) => matcherOf(uninstall).isCopy(violation) && managed(violation.software)),
      mustWait: (uninstall) => {
        if (status?.outOfForceAt) return true;
        const copies = findings.filter(matcherOf(uninstall).isCopy);
        // The command's own version where it is still installed, else each version that is there now.
        const own = copies.filter(({ software }) => text(software?.version) === uninstall.version);
        return (own.length > 0 ? own : copies).some((violation) => !due.has(violation));
      },
      stillRemoves: (uninstall) => {
        const { rule } = uninstall;
        const { isTitle, isCopy } = matcherOf(uninstall);
        if (rule === undefined) return armed.some(isTitle);
        if (rule === null) return armed.some((violation) => !violation.rule && isCopy(violation));
        // Not the rule that the finding of now names: a newer one may cover the title too.
        return found.some((violation) => isCopy(violation) && ruleRemoves(rule, violation.software));
      },
    };
  });
}

/** The rule a command names; 'unreadable' for anything the remediation worker does not write. */
function ruleOfCommand(payload: Record<string, unknown>): RemovalRule | null | undefined | 'unreadable' {
  const { rule } = payload;
  if (rule === undefined || rule === null) return rule;
  return readRemovalRule(rule) ?? 'unreadable';
}

export async function automaticUninstallRefusal(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
): Promise<CommandRevalidationResult> {
  if (!isAutomaticPolicyUninstall(row)) return null;
  const payload = row.payload as Record<string, unknown>;
  const policyId = typeof payload.policyId === 'string' ? payload.policyId : '';
  const name = titleName(payload.name);
  const rule = ruleOfCommand(payload);
  if (!policyId || !name || rule === 'unreadable') return NO_LONGER_APPLIES;

  const shared = row.policyRemovalsOnDevice;
  // This is the only writer of the shared map.
  let reading = shared?.get(policyId) as Promise<RemovalsOnDevice | null> | undefined;
  if (!reading) {
    reading = readPolicyRemovals(reader, row, policyId);
    shared?.set(policyId, reading);
  }
  const removals = await reading;
  if (!removals) return NO_LONGER_APPLIES;
  const uninstall = { name, version: text(payload.version), vendor: text(payload.vendor), catalogId: text(payload.catalogId), rule };
  if (!removals.stillRemoves(uninstall)) return NO_LONGER_APPLIES;
  if (removals.isManaged(uninstall)) return MANAGED_BY_BREEZE;
  return removals.mustWait(uninstall) ? WAITS_AGAIN : null;
}
