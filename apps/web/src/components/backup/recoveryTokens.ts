// What a recovery token is on this page, and the words its list and its details show of it.
import { i18n } from '@/lib/i18n';

export type RecoveryTokenStatus = 'active' | 'revoked' | 'expired' | 'used' | 'completed' | string;
export type RecoveryTokenRestoreType = 'full' | 'selective' | 'bare_metal' | string;

export type BootstrapSnapshot = {
  id?: string | null;
  orgId?: string | null;
  jobId?: string | null;
  deviceId?: string | null;
  configId?: string | null;
  snapshotId?: string | null;
  label?: string | null;
  location?: string | null;
  timestamp?: string | null;
  size?: number | null;
  fileCount?: number | null;
  backupType?: string | null;
  isIncremental?: boolean | null;
  metadata?: Record<string, unknown> | null;
};

export type BootstrapConfig = {
  id?: string | null;
  orgId?: string | null;
  name?: string | null;
  type?: string | null;
  provider?: string | null;
  isActive?: boolean | null;
};

export type BootstrapDownload = {
  type?: string | null;
  method?: string | null;
  url?: string | null;
  pathPrefix?: string | null;
  expiresAt?: string | null;
  requiresAuthentication?: boolean | null;
};

export type RecoveryBootstrapPreview = {
  version?: number | null;
  minHelperVersion?: string | null;
  serverUrl?: string | null;
  releaseUrl?: string | null;
  commandTemplate?: string | null;
  prerequisites?: string[] | null;
  providerType?: string | null;
  backupConfig?: BootstrapConfig | null;
  download?: BootstrapDownload | null;
  snapshot?: BootstrapSnapshot | null;
  targetConfig?: Record<string, unknown> | null;
};

export type LinkedRestoreJob = {
  id?: string | null;
  status?: string | null;
  createdAt?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  restoredFiles?: number | null;
  restoredSize?: number | null;
  result?: Record<string, unknown> | null;
};

export type RecoveryTokenRecord = {
  id: string;
  token?: string | null;
  deviceId?: string | null;
  deviceName?: string | null;
  deviceHostname?: string | null;
  snapshotId?: string | null;
  restoreType?: RecoveryTokenRestoreType;
  status?: RecoveryTokenStatus;
  sessionStatus?: string | null;
  createdAt?: string | null;
  expiresAt?: string | null;
  authenticatedAt?: string | null;
  completedAt?: string | null;
  usedAt?: string | null;
  targetConfig?: Record<string, unknown> | null;
  restoreJobId?: string | null;
  restoreResult?: Record<string, unknown> | null;
  linkedRestoreJob?: LinkedRestoreJob | null;
  bootstrapPreview?: RecoveryBootstrapPreview | null;
  // #12566: the snapshot references files from earlier snapshots, so only
  // the recovery helper (which reports the file-membership capability) can
  // sign in with this token. A browser Preview is always refused.
  requiresRecoveryHelper?: boolean | null;
  notes?: string | null;
};

// #12566: a Preview is a real sign-in with the token. It is not sent when it
// is known to be refused or to compete with a running restore: the token
// already has a recovery session (a helper signed in, or the restore
// finished), or the snapshot needs the helper.
export type PreviewBlockReason = 'sessionActive' | 'needsRecoveryHelper' | 'revoked' | 'expired' | 'used';

export function previewBlockReason(token: RecoveryTokenRecord): PreviewBlockReason | null {
  const dead = deadTokenReason(token);
  if (dead) return dead;
  const session = token.sessionStatus ?? null;
  if (token.authenticatedAt || session === 'authenticated' || session === 'completed') return 'sessionActive';
  if (token.requiresRecoveryHelper) return 'needsRecoveryHelper';
  return null;
}

/** Why the server refuses to build a bundle for the token (it takes an active one only), or null. */
export type TokenBlockReason = 'revoked' | 'expired' | 'used' | 'inUse' | 'snapshotGone';

export function deadTokenReason(token: RecoveryTokenRecord): 'revoked' | 'expired' | 'used' | null {
  if (token.status === 'revoked' || token.status === 'expired') return token.status;
  if (token.status === 'used' || token.status === 'completed') return 'used';
  // Its time can run out while the page is open: the server says so with the next request.
  const ends = token.expiresAt ? Date.parse(token.expiresAt) : Number.NaN;
  return ends <= Date.now() ? 'expired' : null;
}

export function bundleBlockReason(token: RecoveryTokenRecord): TokenBlockReason | null {
  const dead = deadTokenReason(token);
  if (dead) return dead;
  if (token.status !== 'active') return 'inUse';
  return token.snapshotId ? null : 'snapshotGone';
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function toText(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : value == null ? fallback : String(value);
}

/** The states a token can be in, as the server writes them. */
export const TOKEN_STATUSES = ['active', 'authenticated', 'used', 'expired', 'revoked'] as const;
export const TOKEN_RESTORE_TYPES = ['bare_metal', 'full', 'selective'] as const;

/** The state of a token now: one whose time is up is expired, also while the server has not written that yet. */
export const tokenStatus = (token: RecoveryTokenRecord): string => deadTokenReason(token) ?? token.status ?? '';

export function tokenStatusLabel(status: string): string {
  switch (status) {
    case 'active': return i18n.t('backup:recoveryBootstrapTab.active');
    case 'authenticated': return i18n.t('backup:recoveryBootstrapTab.inUse');
    case 'used': return i18n.t('backup:recoveryBootstrapTab.used');
    case 'expired': return i18n.t('backup:recoveryBootstrapTab.expired');
    case 'revoked': return i18n.t('backup:recoveryBootstrapTab.revoked');
    default: return unknownStatus(status);
  }
}

/**
 * Whether a text is, or holds, a secret of a recovery. A person can paste one into the search, and the search is kept
 * in the address. `yes`: the plaintext of a token, whole or without its prefix. `maybe`: a part of one, or the shape
 * of a one-time code. A name can look like that too, so it is a secret unless a token of the list is called so.
 */
export function holdsRecoverySecret(text: string): 'yes' | 'maybe' | 'no' {
  if (/brz_rec_|[a-f0-9]{64}/i.test(text)) return 'yes';
  return /[a-f0-9]{32}/i.test(text) || /^\s*[a-z0-9]{3}-[a-z0-9]{3}-[a-z0-9]{3}\s*$/i.test(text) ? 'maybe' : 'no';
}

/** The token after a sign-in with it, as the server writes its state: one that was used up stays so. */
export function signedInToken(token: RecoveryTokenRecord): RecoveryTokenRecord {
  const opens = token.status === 'active' || (token.status === 'used' && !token.completedAt);
  return opens ? { ...token, status: 'authenticated', sessionStatus: 'authenticated' } : token;
}

/** A state this build does not know is shown as the server writes it, without its underscores. */
function unknownStatus(status: string): string {
  return status ? status.replace(/_/g, ' ') : i18n.t('backup:recordStatus.unknown');
}

/** The session of a token, as the server derives it. */
export function sessionStatusLabel(status: string): string {
  switch (status) {
    case 'pending': return i18n.t('backup:recoveryBootstrapTab.sessionWaiting');
    case 'authenticated': return i18n.t('backup:recoveryBootstrapTab.inUse');
    case 'completed': return i18n.t('backup:recordStatus.completed');
    default: return tokenStatusLabel(status);
  }
}

/** The state of a recovery bundle. */
export function bundleStatusLabel(status: string): string {
  switch (status) {
    case 'pending': return i18n.t('backup:recordStatus.pending');
    case 'building': return i18n.t('backup:recoveryBootstrapTab.bundleStatus.building');
    case 'ready': return i18n.t('backup:recoveryBootstrapTab.bundleStatus.ready');
    case 'ready_signed': return i18n.t('backup:recoveryBootstrapTab.bundleStatus.readySigned');
    case 'legacy_unsigned': return i18n.t('backup:recoveryBootstrapTab.bundleStatus.unsigned');
    case 'failed': return i18n.t('backup:recordStatus.failed');
    case 'expired': return i18n.t('backup:recoveryBootstrapTab.expired');
    default: return unknownStatus(status);
  }
}

/** The state of the restore that a token started. */
export function restoreStatusLabel(status: string): string {
  return i18n.t(/* i18n-dynamic */ `backup:recordStatus.${status}`, { defaultValue: unknownStatus(status) });
}

/**
 * The target of a token in words: where each path goes, and the note that came with it. The row shows it and the
 * search reads it. The server's list leaves the target out: it is known of a token made, loaded or refreshed here.
 */
export function targetText(config?: Record<string, unknown> | null): string | null {
  if (!config || Object.keys(config).length === 0) return null;
  const { targetPaths, notes, ...rest } = config;
  const parts = isRecord(targetPaths)
    ? Object.entries(targetPaths).map(([from, to]) => `${from} \u2192 ${toText(to)}`)
    : targetPaths == null ? [] : [renderJson(targetPaths)];
  if (typeof notes === 'string' && notes.trim()) parts.push(notes.trim());
  if (Object.keys(rest).length > 0) parts.push(JSON.stringify(rest));
  return parts.join(', ') || null;
}

export function statusClassName(status?: string | null): string {
  switch ((status ?? '').toLowerCase()) {
    case 'active':
      return 'bg-success/10 text-success-ink';
    case 'revoked':
      return 'bg-destructive/10 text-destructive-ink';
    case 'expired':
      return 'bg-warning/10 text-warning-ink';
    case 'authenticated':
      return 'bg-primary/10 text-primary-ink';
    case 'used':
      return 'bg-muted text-muted-foreground';
    default:
      return 'bg-muted text-muted-foreground';
  }
}

export function restoreTypeLabel(type?: string | null): string {
  switch (type) {
    case 'full':
      return i18n.t('backup:recoveryBootstrapTab.restoreTypeLabelFull');
    case 'selective':
      return i18n.t('backup:recoveryBootstrapTab.restoreTypeLabelSelective');
    case 'bare_metal':
      return i18n.t('backup:recoveryBootstrapTab.restoreTypeLabelBareMetal');
    default:
      return type
        ? type.replace(/_/g, ' ')
        : i18n.t('backup:recoveryBootstrapTab.restoreTypeLabelUnknown');
  }
}

export function renderJson(value: unknown): string {
  if (value == null) return '-';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
