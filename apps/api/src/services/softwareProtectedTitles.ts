import { isBreezeAgentProductName } from '../routes/agents/agentSelfInventory';

/**
 * Software titles no removal may target (#8959): the Breeze agent, which would
 * carry out the removal, and Breeze Assist. Refused on every removal path: the
 * removal preview (skip), the removal run, and the one-device uninstall route.
 *
 * Breeze Assist's installer registers its Tauri product name, "Breeze Helper",
 * as the Windows DisplayName and the macOS bundle name
 * (apps/helper/src-tauri/tauri.conf.json productName; the WiX template keeps
 * DisplayName on {{product_name}}; agent/internal/helper/install_darwin.go
 * installs "/Applications/Breeze Helper.app"). "Breeze Assist" is its display
 * name everywhere else, so both are listed. Matching is exact on the trimmed,
 * lowercased name, as isBreezeAgentProductName is: a substring match would
 * also catch unrelated products that mention Breeze.
 */
const BREEZE_ASSIST_PRODUCT_NAMES = new Set([
  'breeze assist',
  'breeze helper',
]);

export function isProtectedSoftwareTitle(name: string): boolean {
  return isBreezeAgentProductName(name) || BREEZE_ASSIST_PRODUCT_NAMES.has(name.trim().toLowerCase());
}

export const PROTECTED_SOFTWARE_TITLE_MESSAGE = 'The Breeze agent and Breeze Assist cannot be removed from devices';
