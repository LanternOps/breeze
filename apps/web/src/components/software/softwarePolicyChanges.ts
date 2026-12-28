import { SOFTWARE_POLICY_UNSET_GRACE_PERIOD_HOURS } from "@breeze/shared";

/** The parts of a software policy that decide what it changes on a device. */
export interface SoftwarePolicyRules {
  mode: string;
  enforceMode: boolean;
  rules?: {
    software?: Array<{
      catalogId?: string | null;
      permittedOnly?: boolean;
      autoRemove?: boolean;
      minVersion?: string;
      maxVersion?: string;
    }>;
    /** Programs a user may, or may not, run as administrator. */
    executable?: unknown[];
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
  /** A rule limits the version: another version does not count as its software. */
  limitsVersions: boolean;
  /** What it answers to a request to run a listed program as administrator. */
  administratorRequests: "approves" | "denies" | null;
}

/**
 * What a software policy changes by itself while it is active, as the server's
 * compliance check reads it. An allowlist that allows unknown software finds
 * nothing to uninstall, and only a rule that is linked to a package and does
 * more than permit its software can install it. Requests to run a program as
 * administrator are answered whether the policy enforces or not.
 */
export function softwarePolicyChanges(policy: SoftwarePolicyRules): SoftwarePolicyChanges {
  const options = policy.remediationOptions;
  const hours = Number(options?.gracePeriod);
  const afterHours =
    options?.gracePeriod != null && Number.isFinite(hours)
      ? Math.max(0, Math.floor(hours))
      : SOFTWARE_POLICY_UNSET_GRACE_PERIOD_HOURS;
  const software = policy.rules?.software ?? [];
  const blocks = policy.mode === "blocklist";
  const allows = policy.mode === "allowlist";
  const nothing: SoftwarePolicyChanges = {
    uninstalls: null,
    installs: false,
    afterHours,
    limitsVersions: software.some((rule) => rule.minVersion || rule.maxVersion),
    administratorRequests: !policy.rules?.executable?.length ? null : allows ? "approves" : blocks ? "denies" : null,
  };
  if (!policy.enforceMode) return nothing;
  if (allows) {
    return {
      ...nothing,
      uninstalls: options?.autoUninstall === true && !policy.rules?.allowUnknown ? "notListed" : null,
      installs: options?.autoInstall === true && software.some((rule) => rule.catalogId && !rule.permittedOnly),
    };
  }
  if (!blocks) return nothing;
  if (options?.autoUninstall === true && software.length > 0) return { ...nothing, uninstalls: "listed" };
  return { ...nothing, uninstalls: software.some((rule) => rule.autoRemove === true) ? "marked" : null };
}
