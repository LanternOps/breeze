/**
 * Which catalog version writes change what a device runs.
 *
 * Armed auto-install policies, automations and `latest` deployments resolve
 * the package's latest version at run time, so a new version, a promote, or an
 * edit to a version's download URL or silent arguments changes what runs on
 * devices with no further approval. Those writes need `devices:execute`, as
 * install scripts already do (#6958). Read by the version write paths
 * (services/softwareCatalogOps.ts, routes/software.ts) and by the assistant's
 * permission resolver (services/aiGuardrails.ts), so both doors agree.
 *
 * Dependency-free on purpose: aiGuardrails.ts imports it.
 */

/** Body fields of a version edit that change the installer (the binary-describing fields are not editable). */
export const VERSION_UPDATE_INSTALLER_FIELDS = ['downloadUrl', 'silentInstallArgs', 'silentUninstallArgs'] as const;

/**
 * True for every version create, whatever its body: the new row becomes the
 * package's latest version (insertLatestSoftwareVersion), so it changes what
 * armed auto-install and `latest` deployments run, as a promote does. A
 * create that names no installer still replaces the version they run (with
 * one they cannot install).
 */
export function versionCreateChangesInstaller(_payload: Record<string, unknown>): boolean {
  return true;
}

/**
 * A supported OS list as a comparable key: lower-cased, de-duplicated and
 * sorted. No list (null, empty or not an array) means every OS, as the
 * auto-install eligibility check reads it.
 */
function supportedOsKey(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return '';
  return [...new Set(value.map((os) => String(os).trim().toLowerCase()))].sort().join(',');
}

/**
 * True when a version edit sends a supported OS list different from the
 * stored one (without `existing`, any list sent). The list decides which
 * devices an armed auto-install policy installs the version on, so widening
 * it reaches devices the arming caller never approved.
 */
export function versionUpdateChangesSupportedOs(
  payload: Record<string, unknown>,
  existing?: Record<string, unknown>,
): boolean {
  if (payload.supportedOs === undefined) return false;
  if (!existing) return true;
  return supportedOsKey(payload.supportedOs) !== supportedOsKey(existing.supportedOs);
}

/**
 * True when a version edit sends an installer field, or changes the
 * supported OS list. With `existing`, a field re-sent with its stored value
 * (a form that posts every field) is not a change; without it (the
 * assistant's resolver, which runs before the row is loaded) any such field
 * counts.
 */
export function versionUpdateChangesInstaller(
  payload: Record<string, unknown>,
  existing?: Record<string, unknown>,
): boolean {
  return VERSION_UPDATE_INSTALLER_FIELDS.some((field) => {
    if (payload[field] === undefined) return false;
    if (!existing) return true;
    return (payload[field] ?? null) !== (existing[field] ?? null);
  }) || versionUpdateChangesSupportedOs(payload, existing);
}
