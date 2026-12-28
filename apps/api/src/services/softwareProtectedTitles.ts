/**
 * Software titles no uninstall may target (#8959): the Breeze agent, which
 * would carry out the removal, and Breeze Assist. Refused for every caller at
 * every place a `software_uninstall` row is written (queueCommand,
 * executeCommand, insertQueuedCommandInTransaction and the dispatch seam
 * throw ProtectedSoftwareUninstallError; queueCommandForExecution answers
 * `{ error }` first), so the one-device route, the removal run, the
 * manage_device_software AI tool, the software policy worker and any later
 * caller inherit it. The routes and the AI tool also check up front, to answer
 * with SOFTWARE_REMOVAL_PROTECTED_TITLE before any read.
 *
 * This module imports nothing: commandQueueInsert.ts may not reach `routes/`.
 *
 * Matching is exact on the trimmed, lowercased name: a substring match would
 * also catch unrelated products that mention Breeze.
 */

/**
 * Display names the Breeze agent installer registers, lowercased: the MSI
 * `ProductName` literals (`agent/installer/build-msi.ps1`: `$hostedProductName`
 * / `$selfHostProductName`).
 */
const BREEZE_AGENT_PRODUCT_NAMES = new Set([
  'breeze agent',
  'breeze agent (self-hosted)',
]);

/**
 * Breeze Assist's installer registers its Tauri product name, "Breeze Helper",
 * as the Windows DisplayName and the macOS bundle name
 * (apps/helper/src-tauri/tauri.conf.json productName; the WiX template keeps
 * DisplayName on {{product_name}}; agent/internal/helper/install_darwin.go
 * installs "/Applications/Breeze Helper.app"). "Breeze Assist" is its display
 * name everywhere else, so both are listed.
 */
const BREEZE_ASSIST_PRODUCT_NAMES = new Set([
  'breeze assist',
  'breeze helper',
]);

/** Every protected name, trimmed and lowercased, for a query that must agree with {@link isProtectedSoftwareTitle}. */
export const PROTECTED_SOFTWARE_TITLE_NAMES: readonly string[] = [
  ...BREEZE_AGENT_PRODUCT_NAMES,
  ...BREEZE_ASSIST_PRODUCT_NAMES,
];

/** True when a reported software name is the Breeze agent's own installer entry. */
export function isBreezeAgentProductName(name: string): boolean {
  return BREEZE_AGENT_PRODUCT_NAMES.has(name.trim().toLowerCase());
}

export function isProtectedSoftwareTitle(name: string): boolean {
  return isBreezeAgentProductName(name) || BREEZE_ASSIST_PRODUCT_NAMES.has(name.trim().toLowerCase());
}

export const PROTECTED_SOFTWARE_TITLE_MESSAGE = 'The Breeze agent and Breeze Assist cannot be removed from devices';
export const PROTECTED_SOFTWARE_TITLE_CODE = 'SOFTWARE_REMOVAL_PROTECTED_TITLE' as const;

/** True for a `software_uninstall` whose payload names a protected title. */
export function isProtectedSoftwareUninstall(type: string, payload: unknown): boolean {
  if (type !== 'software_uninstall' || !payload || typeof payload !== 'object') return false;
  const name = (payload as Record<string, unknown>).name;
  return typeof name === 'string' && isProtectedSoftwareTitle(name);
}

export class ProtectedSoftwareUninstallError extends Error {
  readonly code = PROTECTED_SOFTWARE_TITLE_CODE;
  constructor() {
    super(PROTECTED_SOFTWARE_TITLE_MESSAGE);
    this.name = 'ProtectedSoftwareUninstallError';
  }
}

/** Throws before any read or write when the command would uninstall a protected title. */
export function assertNotProtectedSoftwareUninstall(type: string, payload: unknown): void {
  if (isProtectedSoftwareUninstall(type, payload)) throw new ProtectedSoftwareUninstallError();
}
