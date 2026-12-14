/**
 * Preview features per partner: labels, reason bounds and the wire shapes of the
 * platform-admin routes and the signed-in read. Browser-safe: no Node imports.
 */
import type { HiddenFeatureKey } from './featureMaturity';

/** A written reason is required to switch a preview on or off: trimmed length 10–500. */
export const PREVIEW_REASON_MIN_LENGTH = 10;
export const PREVIEW_REASON_MAX_LENGTH = 500;

/** English name and one-line description for every hidden key. */
export const HIDDEN_FEATURE_LABELS: Readonly<
  Record<HiddenFeatureKey, Readonly<{ name: string; description: string }>>
> = Object.freeze({
  c2c_backup: {
    name: 'Cloud Backup',
    description: 'Cloud-to-cloud backup of Microsoft 365 data.',
  },
  device_compare: {
    name: 'Device comparison',
    description: 'Compare the hardware and software of selected devices side by side.',
  },
  session_recording: {
    name: 'Session recording link',
    description: "A link to a remote session's recording in session history.",
  },
  asset_circuits: {
    name: 'Asset circuits',
    description: 'WAN circuits on devices and network assets, with provider and served sites.',
  },
  backup_client_encryption: {
    name: 'Backup encryption',
    description: 'The Encryption tab of the backup page.',
  },
  backup_vm_restore_new: {
    name: 'VM restore',
    description: 'Restore a backup as a new Hyper-V virtual machine.',
  },
  backup_instant_boot: {
    name: 'Instant boot',
    description: 'Start a virtual machine directly from a backup.',
  },
  hp_warranty_collection: {
    name: 'HP warranty collection',
    description: 'Collect HP warranty details from the device.',
  },
  remote_multi_monitor: {
    name: 'Display picker (viewer)',
    description: 'Choose which display to view in the remote desktop viewer.',
  },
  device_list_v2: {
    name: 'New device list',
    description: 'The Devices page list that filters, sorts and pages on the server.',
  },
});

/** One row of `GET /admin/preview-features`. */
export interface AdminPreviewFeatureRow {
  key: HiddenFeatureKey;
  name: string;
  description: string;
  partnerPreviewable: boolean;
  /** Listed in the server's BREEZE_PREVIEW_FEATURES: on for every partner. */
  serverWide: boolean;
  /** Partners with a stored grant for this key, by name. */
  partners: { id: string; name: string }[];
}

/** One row of `GET /admin/partners/:partnerId/preview-features`. */
export interface AdminPartnerPreviewRow {
  key: HiddenFeatureKey;
  partnerPreviewable: boolean;
  serverWide: boolean;
  /** A grant is stored for this partner. */
  enabled: boolean;
  enabledAt: string | null;
  reason: string | null;
  enabledBy: { id: string; name: string | null; email: string | null } | null;
}

/** `GET /config/preview-features`: the effective preview keys of the signed-in session. */
export interface SessionPreviewFeatures {
  previewFeatures: HiddenFeatureKey[];
  /** The session partner's grants: key and time only, never the reason or who. */
  partnerPreviews: { key: HiddenFeatureKey; enabledAt: string }[];
}
