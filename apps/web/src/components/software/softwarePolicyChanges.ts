import { SOFTWARE_POLICY_UNSET_GRACE_PERIOD_HOURS } from "@breeze/shared";

/** The parts of a software policy that decide what it changes on a device. */
export interface SoftwarePolicyRules {
  mode: string;
  enforceMode: boolean;
  rules?: {
    software?: Array<{ catalogId?: string | null; permittedOnly?: boolean; autoRemove?: boolean }>;
    allowUnknown?: boolean;
  } | null;
  remediationOptions?: {
    autoUninstall?: boolean;
    autoInstall?: boolean;
    gracePeriod?: number;
  } | null;
}

export interface SoftwarePolicyChanges {
  /** What the policy uninstalls by itself; null for nothing. */
  uninstalls: "listed" | "notListed" | "marked" | null;
  /** Whether it installs missing software by itself. */
  installs: boolean;
  /** Hours between the check that finds something and the change. */
  afterHours: number;
}

/**
 * What a software policy changes by itself while it is active, as the server's
 * compliance check reads it. An allowlist that allows unknown software finds
 * nothing to uninstall, and only a rule that is linked to a package and does
 * more than permit its software can install it.
 */
export function softwarePolicyChanges(policy: SoftwarePolicyRules): SoftwarePolicyChanges {
  const options = policy.remediationOptions;
  const hours = Number(options?.gracePeriod);
  const afterHours =
    options?.gracePeriod != null && Number.isFinite(hours)
      ? Math.max(0, Math.floor(hours))
      : SOFTWARE_POLICY_UNSET_GRACE_PERIOD_HOURS;
  if (!policy.enforceMode) return { uninstalls: null, installs: false, afterHours };

  const software = policy.rules?.software ?? [];
  if (policy.mode === "allowlist") {
    return {
      uninstalls: options?.autoUninstall === true && !policy.rules?.allowUnknown ? "notListed" : null,
      installs: options?.autoInstall === true && software.some((rule) => rule.catalogId && !rule.permittedOnly),
      afterHours,
    };
  }
  if (policy.mode !== "blocklist") return { uninstalls: null, installs: false, afterHours };
  const marked = software.some((rule) => rule.autoRemove === true);
  const uninstalls =
    options?.autoUninstall === true && software.length > 0 ? "listed" : marked ? "marked" : null;
  return { uninstalls, installs: false, afterHours };
}
