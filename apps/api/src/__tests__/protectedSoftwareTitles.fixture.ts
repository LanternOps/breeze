/**
 * Names every uninstall path must refuse (#8959): the Breeze agent's installer
 * entries and Breeze Assist's, in the casing and spacing devices report.
 * Shared by the one-device route, the manage_device_software AI tool and the
 * command queue tests, so all of them assert the same set.
 */
export const PROTECTED_SOFTWARE_TITLE_SAMPLES = [
  'Breeze Agent',
  'breeze agent (self-hosted)',
  'Breeze Assist',
  '  BREEZE HELPER ',
] as const;
