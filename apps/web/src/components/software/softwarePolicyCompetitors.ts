/**
 * #9635 — a device follows ONE software policy. These helpers render the API's
 * "which policy wins instead" detail (GET /software-policies/:id/coverage and
 * the SOFTWARE_POLICY_WOULD_NOT_APPLY refusal from Inventory Approve / Deny).
 */
import type { SoftwareListReach } from "@breeze/shared";
import { i18n } from "@/lib/i18n";
import { formatNumber } from "@/lib/i18n/format";
import { softwarePolicyDisplayName } from "./softwarePolicyName";

export const SOFTWARE_POLICY_WOULD_NOT_APPLY = "SOFTWARE_POLICY_WOULD_NOT_APPLY";

export type SoftwarePolicyCompetitor = {
  policyId: string | null;
  name: string | null;
  mode: string | null;
  partnerWide: boolean;
  configPolicyId: string;
  configPolicyName: string | null;
  deviceCount: number;
};

export type SoftwarePolicyCoverage = {
  assignedDeviceCount: number;
  appliesToDeviceCount: number;
  overriddenBy: SoftwarePolicyCompetitor[];
};

/** `"Default Allowlist"`, `partner-wide "MSP Blocklist"`, or "another software policy". */
export function competitorLabel(c: SoftwarePolicyCompetitor): string {
  if (!c.name) return i18n.t("policies:software.policyCoverage.anotherPolicy");
  const quoted = `"${softwarePolicyDisplayName(c.name)}"`;
  return c.partnerWide
    ? i18n.t("policies:software.policyCoverage.partnerWide", { name: quoted })
    : quoted;
}

export function competitorList(list: SoftwarePolicyCompetitor[]): string {
  return list.map(competitorLabel).join(", ");
}

/** How many names a note gives before it only says that there are more. */
const NAMED_MAX = 3;

/** The first few names, and how many more. `cutAt`: the server names at most so many, so at that length the number is not known. */
export function firstNames(names: readonly string[], cutAt = Infinity): string {
  const more = names.length - NAMED_MAX;
  const shown = names.slice(0, NAMED_MAX).join(", ");
  if (names.length >= cutAt) return i18n.t("policies:software.softwareInventory.approved.andOthers", { names: shown });
  return more > 0 ? i18n.t("common:list.bulkResult.namesMore", { names: shown, more: formatNumber(more) }) : shown;
}

/** An Approve: the devices that another policy decides, and the policies that the reader may see. */
export function reachNote({ decidedElsewhere, by }: SoftwareListReach): string {
  const formatted = formatNumber(decidedElsewhere);
  if (!by.some((policy) => policy.name)) {
    return i18n.t("policies:software.softwareInventory.approved.elsewhere", { count: decidedElsewhere, formatted });
  }
  const names = by.map(({ name, deviceCount }) => {
    const label = name ? `"${softwarePolicyDisplayName(name)}"` : i18n.t("policies:software.softwareInventory.approved.anotherPolicy");
    return `${label} (${formatNumber(deviceCount)})`;
  });
  return i18n.t("policies:software.softwareInventory.approved.elsewhereNamed", {
    count: decidedElsewhere,
    formatted,
    names: firstNames(names),
  });
}

type RefusalBody = {
  policyName?: unknown;
  sameMode?: unknown;
  winners?: unknown;
};

/** User-facing copy for a SOFTWARE_POLICY_WOULD_NOT_APPLY refusal, or undefined if the body lacks detail. */
export function wouldNotApplyMessage(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const { policyName, sameMode, winners } = body as RefusalBody;
  if (typeof policyName !== "string" || !Array.isArray(winners) || winners.length === 0) {
    return undefined;
  }
  const list = winners as SoftwarePolicyCompetitor[];
  const primary = list[0]!;
  if (sameMode === true && primary.name) {
    return i18n.t("policies:software.softwareInventory.policyWouldNotApplySameMode", {
      policy: softwarePolicyDisplayName(policyName),
      winners: competitorList(list),
      winner: `"${softwarePolicyDisplayName(primary.name)}"`,
    });
  }
  return i18n.t("policies:software.softwareInventory.policyWouldNotApply", {
    policy: softwarePolicyDisplayName(policyName),
    winners: competitorList(list),
    configPolicy: primary.configPolicyName
      ? `"${primary.configPolicyName}"`
      : i18n.t("policies:software.softwareInventory.theWinningConfigPolicy"),
  });
}
