import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCopy,
  Copy,
  Filter,
  Loader2,
  LockKeyhole,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  TerminalSquare,
  Trash2,
} from 'lucide-react';
import { usePermissions } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, handleActionError, runAction } from '../../lib/runAction';
import {
  isUnattestedRestoreStepUp,
  suppressUnattestedRestoreStepUpToast,
  useUnattestedRestoreStepUp,
  type UnattestedRestoreExtras,
} from './useUnattestedRestoreStepUp';
import { suppressSecondFactorStepUpToast, useSecondFactorStepUp } from '../shared/useSecondFactorStepUp';
import { formatBytes, formatTime } from './backupDashboardHelpers';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useOrgScope } from '@/hooks/useOrgScope';
import { ErrorState } from '../shared/states/ErrorState';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import BareMetalRecoveryPanel from './BareMetalRecoveryPanel';
import RestoreResultNotices, { isAdvisoryRestoreWarning } from './RestoreResultNotices';
import { isIncomplete, recoveryOptionLabel } from './snapshotCoverage';
import { useTokenRequests } from './useTokenRequests';
import { useTranslation } from 'react-i18next';
import MaturityBadge from '../shared/MaturityBadge';
import { i18n } from '@/lib/i18n';
import { DeviceCell } from '../shared/list';

type RecoveryTokenStatus = 'active' | 'revoked' | 'expired' | 'used' | 'completed' | string;
type RecoveryTokenRestoreType = 'full' | 'selective' | 'bare_metal' | string;

type SnapshotSummary = {
  coverageKind: string;
  /** What the server says of it; undefined when the answer does not say. */
  bareMetalRestorable?: boolean;
  id: string;
  label?: string | null;
  deviceName?: string | null;
  timestamp?: string | null;
};

type BootstrapSnapshot = {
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

type BootstrapConfig = {
  id?: string | null;
  orgId?: string | null;
  name?: string | null;
  type?: string | null;
  provider?: string | null;
  isActive?: boolean | null;
};

type BootstrapDownload = {
  type?: string | null;
  method?: string | null;
  url?: string | null;
  pathPrefix?: string | null;
  expiresAt?: string | null;
  requiresAuthentication?: boolean | null;
};

type RecoveryBootstrapPreview = {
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

type LinkedRestoreJob = {
  id?: string | null;
  status?: string | null;
  createdAt?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  restoredFiles?: number | null;
  restoredSize?: number | null;
  result?: Record<string, unknown> | null;
};

type RecoveryMediaArtifact = {
  id: string;
  tokenId: string;
  snapshotId: string;
  platform: string;
  architecture: string;
  status: string;
  checksumSha256?: string | null;
  signatureFormat?: string | null;
  signingKeyId?: string | null;
  signedAt?: string | null;
  publicKey?: string | null;
  publicKeyPath?: string | null;
  metadata?: Record<string, unknown> | null;
  createdAt?: string | null;
  completedAt?: string | null;
  downloadPath?: string | null;
  signatureDownloadPath?: string | null;
};

// W04b: the recovery boot-media catalog is no longer a per-token, per-org
// artifact (built on demand) — it's the release-built
// breeze-recovery-linux-{amd64,arm64}.iso, the same two rows for every org.
// See GET /backup/bmr/boot-media (routes/backup/bmr.ts) and
// agent/recovery-media/.
type RecoveryMediaCatalogEntry = {
  platform: string;
  arch: string;
  version: string;
  filename: string;
  downloadUrl: string;
  sha256: string | null;
  size: number | null;
};

type RecoveryTokenRecord = {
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
type PreviewBlockReason = 'sessionActive' | 'needsRecoveryHelper' | 'revoked' | 'expired' | 'used';

function previewBlockReason(token: RecoveryTokenRecord): PreviewBlockReason | null {
  const dead = deadTokenReason(token);
  if (dead) return dead;
  const session = token.sessionStatus ?? null;
  if (token.authenticatedAt || session === 'authenticated' || session === 'completed') return 'sessionActive';
  if (token.requiresRecoveryHelper) return 'needsRecoveryHelper';
  return null;
}

/** Why the server refuses to build a bundle for the token (it takes an active one only), or null. */
type TokenBlockReason = 'revoked' | 'expired' | 'used' | 'inUse' | 'snapshotGone';

function deadTokenReason(token: RecoveryTokenRecord): 'revoked' | 'expired' | 'used' | null {
  if (token.status === 'revoked' || token.status === 'expired') return token.status;
  if (token.status === 'used' || token.status === 'completed') return 'used';
  // Its time can run out while the page is open: the server says so with the next request.
  const ends = token.expiresAt ? Date.parse(token.expiresAt) : Number.NaN;
  return ends <= Date.now() ? 'expired' : null;
}

function bundleBlockReason(token: RecoveryTokenRecord): TokenBlockReason | null {
  const dead = deadTokenReason(token);
  if (dead) return dead;
  if (token.status !== 'active') return 'inUse';
  return token.snapshotId ? null : 'snapshotGone';
}

type TokenStatusFilter = RecoveryTokenStatus | 'all';
type RestoreTypeFilter = RecoveryTokenRestoreType | 'all';

// Earlier versions kept the token list in the browser. It is removed on load.
const LEGACY_STORAGE_KEY = 'breeze-backup-recovery-bootstrap-catalog';
const TOKEN_PAGE_SIZE = 100;
/** The most pages that one press of "Load more" reads while they bring nothing new. */
const MAX_TOKEN_READS = 10;

type TokenPage = { tokens: RecoveryTokenRecord[]; rows: number; total: number | null };

async function readTokenPage(offset: number): Promise<TokenPage> {
  const response = await fetchWithAuth(`/backup/bmr/tokens?limit=${TOKEN_PAGE_SIZE}${offset > 0 ? `&offset=${offset}` : ''}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload: unknown = await response.json();
  const data = isRecord(payload) && Array.isArray(payload.data) ? payload.data : Array.isArray(payload) ? payload : [];
  const pagination = isRecord(payload) && isRecord(payload.pagination) ? payload.pagination : null;
  return {
    tokens: data.filter((item): item is Record<string, unknown> => isRecord(item)).map((item) => toTokenRecord(item)),
    rows: data.length,
    total: typeof pagination?.total === 'number' ? pagination.total : null,
  };
}

async function readSnapshots(): Promise<SnapshotSummary[]> {
  const response = await fetchWithAuth('/backup/snapshots');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = normalizeApiResponse(await response.json());
  const list: unknown[] = Array.isArray(payload.snapshots) ? payload.snapshots : Array.isArray(payload) ? payload : [];
  return list.flatMap((item) => {
    if (!isRecord(item) || !toText(item.id)) return [];
    return [{
      id: toText(item.id),
      coverageKind: toText(item.coverageKind),
      bareMetalRestorable: item.bareMetalRestorable === undefined ? undefined : item.bareMetalRestorable === true,
      label: item.label == null ? null : toText(item.label),
      deviceName: item.deviceName == null ? null : toText(item.deviceName),
      timestamp: toText(item.createdAt ?? item.timestamp) || null,
    }];
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toText(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : value == null ? fallback : String(value);
}

function toNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toMaybeRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function renderTrustMetadata(metadata: Record<string, unknown> | null | undefined, keys: string[]) {
  if (!metadata) return null;
  const rows = keys
    .map((key) => {
      const value = metadata[key];
      if (value == null || value === '') return null;
      return { key, value: typeof value === 'string' ? value : JSON.stringify(value) };
    })
    .filter(Boolean) as Array<{ key: string; value: string }>;
  if (rows.length === 0) return null;

  return (
    <div className="mt-2 space-y-1 chart-legend-xs text-muted-foreground">
      {rows.map((row) => (
        <p key={row.key}>
          {row.key}: <span className="break-all font-mono">{row.value}</span>
        </p>
      ))}
    </div>
  );
}

function getRecoveryServerBase(): string {
  const raw = import.meta.env.PUBLIC_API_URL || '';
  if (!raw) {
    return typeof window !== 'undefined' ? window.location.origin.replace(/\/$/, '') : '';
  }

  try {
    return new URL(raw, typeof window !== 'undefined' ? window.location.origin : 'http://localhost').origin;
  } catch {
    return raw.replace(/\/$/, '');
  }
}

function buildCliCommand(token: string): string {
  const server = getRecoveryServerBase();
  return `breeze-backup bmr-recover --token ${token} --server ${server}`;
}

function normalizeApiResponse<T = Record<string, unknown>>(payload: unknown): T {
  if (isRecord(payload) && 'data' in payload) {
    return (payload as Record<string, unknown>).data as T;
  }
  return (isRecord(payload) ? payload : {}) as T;
}

function toTokenRecord(raw: Record<string, unknown>, fallback?: Partial<RecoveryTokenRecord>): RecoveryTokenRecord {
  const bootstrapPreview = isRecord(raw.bootstrapPreview)
    ? (raw.bootstrapPreview as RecoveryBootstrapPreview)
    : isRecord(raw.bootstrap)
      ? ({
          version: typeof raw.bootstrap.version === 'number' ? raw.bootstrap.version : null,
          minHelperVersion: raw.bootstrap.minHelperVersion == null ? null : toText(raw.bootstrap.minHelperVersion),
          serverUrl: raw.bootstrap.serverUrl == null ? null : toText(raw.bootstrap.serverUrl),
          releaseUrl: raw.bootstrap.releaseUrl == null ? null : toText(raw.bootstrap.releaseUrl),
          commandTemplate: raw.bootstrap.commandTemplate == null ? null : toText(raw.bootstrap.commandTemplate),
          prerequisites: Array.isArray(raw.bootstrap.prerequisites)
            ? raw.bootstrap.prerequisites.map((item) => toText(item))
            : null,
          providerType: isRecord(raw.bootstrap.provider)
            ? (raw.bootstrap.provider.type == null ? null : toText(raw.bootstrap.provider.type))
            : raw.bootstrap.providerType == null
              ? null
              : toText(raw.bootstrap.providerType),
          backupConfig: isRecord(raw.bootstrap.provider)
            ? (isRecord(raw.bootstrap.provider.backupConfig)
              ? (raw.bootstrap.provider.backupConfig as BootstrapConfig)
              : null)
            : isRecord(raw.bootstrap.backupConfig)
              ? (raw.bootstrap.backupConfig as BootstrapConfig)
              : null,
          download: isRecord(raw.bootstrap.download)
            ? ({
                type: raw.bootstrap.download.type == null ? null : toText(raw.bootstrap.download.type),
                method: raw.bootstrap.download.method == null ? null : toText(raw.bootstrap.download.method),
                url: raw.bootstrap.download.url == null ? null : toText(raw.bootstrap.download.url),
                pathPrefix: raw.bootstrap.download.pathPrefix == null ? null : toText(raw.bootstrap.download.pathPrefix),
                expiresAt: raw.bootstrap.download.expiresAt == null ? null : toText(raw.bootstrap.download.expiresAt),
                requiresAuthentication:
                  typeof raw.bootstrap.download.requiresAuthentication === 'boolean'
                    ? raw.bootstrap.download.requiresAuthentication
                    : null,
              } satisfies BootstrapDownload)
            : null,
          snapshot: isRecord(raw.snapshot)
            ? (raw.snapshot as BootstrapSnapshot)
            : isRecord(raw.bootstrap.snapshot)
              ? (raw.bootstrap.snapshot as BootstrapSnapshot)
              : null,
          targetConfig: toMaybeRecord(raw.targetConfig) ?? toMaybeRecord(raw.bootstrap.targetConfig),
        } as RecoveryBootstrapPreview)
      : fallback?.bootstrapPreview ?? null;

  const linkedRestoreJob = isRecord(raw.linkedRestoreJob)
    ? ({
        id: raw.linkedRestoreJob.id == null ? null : toText(raw.linkedRestoreJob.id),
        status: raw.linkedRestoreJob.status == null ? null : toText(raw.linkedRestoreJob.status),
        createdAt: raw.linkedRestoreJob.createdAt == null ? null : toText(raw.linkedRestoreJob.createdAt),
        startedAt: raw.linkedRestoreJob.startedAt == null ? null : toText(raw.linkedRestoreJob.startedAt),
        completedAt: raw.linkedRestoreJob.completedAt == null ? null : toText(raw.linkedRestoreJob.completedAt),
        restoredFiles: toNumber(raw.linkedRestoreJob.restoredFiles),
        restoredSize: toNumber(raw.linkedRestoreJob.restoredSize),
        result: toMaybeRecord(raw.linkedRestoreJob.result),
      } satisfies LinkedRestoreJob)
    : fallback?.linkedRestoreJob ?? null;

  return {
    id: toText(raw.id, fallback?.id ?? ''),
    token: raw.token == null ? fallback?.token ?? null : toText(raw.token),
    deviceId: raw.deviceId == null ? fallback?.deviceId ?? null : toText(raw.deviceId),
    deviceName: isRecord(raw.device)
      ? (raw.device.displayName == null
        ? raw.device.hostname == null
          ? fallback?.deviceName ?? null
          : toText(raw.device.hostname)
        : toText(raw.device.displayName))
      : fallback?.deviceName ?? null,
    deviceHostname: isRecord(raw.device) && raw.device.hostname != null
      ? toText(raw.device.hostname)
      : fallback?.deviceHostname ?? null,
    snapshotId: raw.snapshotId == null ? fallback?.snapshotId ?? null : toText(raw.snapshotId),
    restoreType: raw.restoreType == null ? fallback?.restoreType ?? 'full' : toText(raw.restoreType),
    status: raw.status == null ? fallback?.status ?? 'active' : toText(raw.status),
    sessionStatus: raw.sessionStatus == null ? fallback?.sessionStatus ?? null : toText(raw.sessionStatus),
    createdAt: raw.createdAt == null ? fallback?.createdAt ?? null : toText(raw.createdAt),
    expiresAt: raw.expiresAt == null ? fallback?.expiresAt ?? null : toText(raw.expiresAt),
    authenticatedAt: raw.authenticatedAt == null ? fallback?.authenticatedAt ?? null : toText(raw.authenticatedAt),
    completedAt: raw.completedAt == null ? fallback?.completedAt ?? null : toText(raw.completedAt),
    usedAt: raw.usedAt == null ? fallback?.usedAt ?? null : toText(raw.usedAt),
    targetConfig: toMaybeRecord(raw.targetConfig) ?? fallback?.targetConfig ?? null,
    restoreJobId: linkedRestoreJob?.id ?? (raw.restoreJobId == null ? fallback?.restoreJobId ?? null : toText(raw.restoreJobId)),
    restoreResult: linkedRestoreJob?.result ?? toMaybeRecord(raw.restoreResult) ?? fallback?.restoreResult ?? null,
    linkedRestoreJob,
    bootstrapPreview,
    requiresRecoveryHelper: typeof raw.requiresRecoveryHelper === 'boolean'
      ? raw.requiresRecoveryHelper
      : fallback?.requiresRecoveryHelper ?? null,
    notes: raw.notes == null ? fallback?.notes ?? null : toText(raw.notes),
  };
}

function toMediaRecord(raw: Record<string, unknown>): RecoveryMediaArtifact {
  return {
    id: toText(raw.id),
    tokenId: toText(raw.tokenId),
    snapshotId: toText(raw.snapshotId),
    platform: toText(raw.platform),
    architecture: toText(raw.architecture),
    status: toText(raw.status),
    checksumSha256: raw.checksumSha256 == null ? null : toText(raw.checksumSha256),
    signatureFormat: raw.signatureFormat == null ? null : toText(raw.signatureFormat),
    signingKeyId: raw.signingKeyId == null ? null : toText(raw.signingKeyId),
    signedAt: raw.signedAt == null ? null : toText(raw.signedAt),
    publicKey: raw.publicKey == null ? null : toText(raw.publicKey),
    publicKeyPath: raw.publicKeyPath == null ? null : toText(raw.publicKeyPath),
    metadata: toMaybeRecord(raw.metadata),
    createdAt: raw.createdAt == null ? null : toText(raw.createdAt),
    completedAt: raw.completedAt == null ? null : toText(raw.completedAt),
    downloadPath: raw.downloadPath == null ? null : toText(raw.downloadPath),
    signatureDownloadPath: raw.signatureDownloadPath == null ? null : toText(raw.signatureDownloadPath),
  };
}

function toMediaCatalogEntry(raw: Record<string, unknown>): RecoveryMediaCatalogEntry {
  return {
    platform: toText(raw.platform),
    arch: toText(raw.arch),
    version: toText(raw.version),
    filename: toText(raw.filename),
    downloadUrl: toText(raw.downloadUrl),
    sha256: raw.sha256 == null ? null : toText(raw.sha256),
    size: typeof raw.size === 'number' ? raw.size : null,
  };
}

function formatStatusLabel(status?: string | null): string {
  if (!status) return 'Unknown';
  return status.replace(/_/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
}

/**
 * The target of a token in words: where each path goes, and the note that came with it. The row shows it and the
 * search reads it. The server's list leaves the target out: it is known of a token made, loaded or refreshed here.
 */
function targetText(config?: Record<string, unknown> | null): string | null {
  if (!config || Object.keys(config).length === 0) return null;
  const { targetPaths, notes, ...rest } = config;
  const parts = isRecord(targetPaths)
    ? Object.entries(targetPaths).map(([from, to]) => `${from} \u2192 ${toText(to)}`)
    : targetPaths == null ? [] : [renderJson(targetPaths)];
  if (typeof notes === 'string' && notes.trim()) parts.push(notes.trim());
  if (Object.keys(rest).length > 0) parts.push(JSON.stringify(rest));
  return parts.join(', ') || null;
}

function statusClassName(status?: string | null): string {
  switch ((status ?? '').toLowerCase()) {
    case 'active':
      return 'bg-success/10 text-success-ink';
    case 'revoked':
      return 'bg-destructive/10 text-destructive-ink';
    case 'expired':
      return 'bg-warning/10 text-warning-ink';
    case 'completed':
      return 'bg-primary/10 text-primary-ink';
    case 'used':
      return 'bg-muted text-muted-foreground';
    default:
      return 'bg-muted text-muted-foreground';
  }
}

function restoreTypeLabel(type?: string | null): string {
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

function renderJson(value: unknown): string {
  if (value == null) return '-';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

// restoreFailureReason pulls the human-readable failure reason out of a
// recovery's restore result. The agent now sets a terminal `error` naming
// the first thing that went wrong (agent/internal/backup/bmr/bmr.go), which
// the API persists into the restore job's result jsonb
// (routes/backup/bmr.ts). Older recoveries — and any run whose failure was
// only ever recorded as a warning — fall back to the first warning, so a
// failed recovery is never presented with no reason at all (#5479). A
// completed recovery has no failure reason, and advisory warnings (files-only
// Windows recovery, unattested snapshot, vault fallback) are never one; those
// are shown by RestoreResultNotices instead.
// Returns null when there is genuinely nothing to show.
export function restoreFailureReason(result: Record<string, unknown> | null | undefined): string | null {
  if (!result) return null;
  const error = result.error;
  if (typeof error === 'string' && error.trim() !== '') return error.trim();
  if (result.status === 'completed') return null;
  const warnings = result.warnings;
  if (Array.isArray(warnings)) {
    for (const warning of warnings) {
      if (typeof warning !== 'string' || warning.trim() === '') continue;
      if (isAdvisoryRestoreWarning(warning)) continue;
      return warning.trim();
    }
  }
  return null;
}

function DetailLine({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="rounded-md border bg-background/80 p-3">
      <p className="chart-legend-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</p>
      <div className="mt-1 text-sm text-foreground">{value}</div>
    </div>
  );
}

export default function RecoveryBootstrapTab() {
  const { orgId } = useOrgScope();
  useEffect(() => {
    try {
      window.localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch {
      // Storage can be blocked; then nothing was kept either.
    }
  }, []);
  // Everything below belongs to one organization: another one starts over.
  return <RecoveryBootstrap key={orgId ?? 'none'} />;
}

function RecoveryBootstrap() {
  const { t } = useTranslation('backup');
  const [snapshots, setSnapshots] = useState<SnapshotSummary[]>([]);
  const [catalog, setCatalog] = useState<RecoveryTokenRecord[]>([]);
  // The same list for a request that ends later than the render it began in.
  const catalogNow = useRef<RecoveryTokenRecord[]>(catalog);
  const changeCatalog = useCallback((change: (current: RecoveryTokenRecord[]) => RecoveryTokenRecord[]) => {
    catalogNow.current = change(catalogNow.current);
    setCatalog(catalogNow.current);
  }, []);
  const requests = useTokenRequests();
  const { permissions, can } = usePermissions();
  // Unknown permissions (still loading) refuse nothing: the server's answer decides.
  const mayWrite = !permissions || can('backup', 'write');
  const mayCreate = mayWrite && (!permissions || can('devices', 'execute'));
  // Where the next read of the server's list starts, and how long that list is. `more` counts only without a total.
  const [tokenPaging, setTokenPaging] = useState<{ next: number; total: number | null; more: boolean }>({ next: 0, total: null, more: false });
  const [tokensFailed, setTokensFailed] = useState<'first' | 'more' | null>(null);
  const [loadingTokens, setLoadingTokens] = useState(true);
  const [snapshotsFailed, setSnapshotsFailed] = useState(false);
  const [mediaCatalog, setMediaCatalog] = useState<RecoveryMediaArtifact[]>([]);
  // null until the server has answered: only then can the list be called empty.
  const [bootMediaCatalog, setBootMediaCatalog] = useState<RecoveryMediaCatalogEntry[] | null>(null);
  const [bundlesFailed, setBundlesFailed] = useState(false);
  const [bootMediaFailed, setBootMediaFailed] = useState(false);
  const [selectedTokenId, setSelectedTokenId] = useState<string>('');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<TokenStatusFilter>('all');
  const [restoreTypeFilter, setRestoreTypeFilter] = useState<RestoreTypeFilter>('all');
  const [loadTokenId, setLoadTokenId] = useState('');
  const [creating, setCreating] = useState(false);
  const [loadingSnapshots, setLoadingSnapshots] = useState(true);
  // Tokens this page previewed successfully: their session is the Preview's
  // own, so the "Preview is unavailable" note is not shown beside the bundle.
  const [previewedTokenIds, setPreviewedTokenIds] = useState<string[]>([]);
  const [copyStatusId, setCopyStatusId] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const [errorReasons, setErrorReasons] = useState<string[]>([]);
  const [tokenMessage, setTokenMessage] = useState<string>();
  const [loadingMedia, setLoadingMedia] = useState(false);
  const [createSnapshotId, setCreateSnapshotId] = useState('');
  // Null until the person chooses one: it then follows the snapshot.
  const [chosenRestoreType, setChosenRestoreType] = useState<RecoveryTokenRestoreType | null>(null);
  const createSnapshot = snapshots.find((snapshot) => snapshot.id === createSnapshotId);
  const createRestoreType = chosenRestoreType ?? (createSnapshot?.bareMetalRestorable ? 'bare_metal' : 'full');
  const [createExpiresInHours, setCreateExpiresInHours] = useState('24');
  const [createTargetConfig, setCreateTargetConfig] = useState('');
  const [bundlePlatform, setBundlePlatform] = useState('linux');
  const [bundleArchitecture, setBundleArchitecture] = useState('amd64');

  // Tokens revoked here: a list of bundles that was read before that still calls theirs ready.
  const revokedHere = useRef(new Set<string>());
  const asRevoked = (artifact: RecoveryMediaArtifact): RecoveryMediaArtifact => (revokedHere.current.has(artifact.tokenId)
    ? { ...artifact, status: 'expired', downloadPath: null, signatureDownloadPath: null } : artifact);
  const newestArtifacts = useRef(0);

  // Two lists: one that cannot be read says so and does not take the other with it.
  const refreshArtifacts = useCallback(async () => {
    const mine = ++newestArtifacts.current;
    const read = async (path: string): Promise<Record<string, unknown>[] | null> => {
      try {
        const response = await fetchWithAuth(path);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload: unknown = await response.json();
        const rows = isRecord(payload) && Array.isArray(payload.data) ? payload.data : Array.isArray(payload) ? payload : [];
        return rows.filter((item): item is Record<string, unknown> => isRecord(item));
      } catch (err) {
        console.error('Failed to load recovery media', err);
        return null;
      }
    };
    const [bundles, bootMedia] = await Promise.all([
      read('/backup/bmr/media?limit=100'),
      read('/backup/bmr/boot-media?limit=100'),
    ]);
    if (!mounted.current || mine !== newestArtifacts.current) return;
    setBundlesFailed(bundles === null);
    if (bundles) setMediaCatalog(bundles.map(toMediaRecord).map(asRevoked));
    setBootMediaFailed(bootMedia === null);
    if (bootMedia) setBootMediaCatalog(bootMedia.map(toMediaCatalogEntry));
  }, []);

  // Only a component that is still shown takes an answer: the organization in
  // view can change while a read is under way.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadSnapshots = useCallback(async () => {
    setLoadingSnapshots(true);
    try {
      const next = await readSnapshots();
      if (!mounted.current) return;
      setSnapshots(next);
      setSnapshotsFailed(false);
    } catch (err) {
      console.error('Failed to load snapshots', err);
      if (mounted.current) setSnapshotsFailed(true);
    } finally {
      if (mounted.current) setLoadingSnapshots(false);
    }
  }, []);

  // Tokens created here so far: a list read meanwhile may or may not count the new one.
  const createdTokens = useRef(0);
  const loadTokens = useCallback(async (from: number) => {
    setLoadingTokens(true);
    let created = createdTokens.current;
    let offset = from;
    let reads = 0;
    try {
      for (;;) {
        const page = await readTokenPage(offset);
        if (!mounted.current) return;
        reads += 1;
        // Rows can move between two reads, so a page may repeat a token.
        const known = new Set(catalogNow.current.map((item) => item.id));
        const fresh = page.tokens.filter((item) => !known.has(item.id));
        changeCatalog((prev) => [...prev, ...fresh]);
        const end = offset + page.rows;
        // For the same reason one can still be missing behind the last page: the next read starts over.
        offset = page.rows === 0 || (page.total !== null && end >= page.total) ? 0 : end;
        const more = page.rows === TOKEN_PAGE_SIZE;
        setTokenPaging({ next: offset, total: page.total, more });
        if (createdTokens.current !== created) {
          created = createdTokens.current;
          offset = 0;
          reads = 0;
          continue;
        }
        const missing = page.total === null ? more : catalogNow.current.length < page.total;
        const round = 1 + Math.ceil((page.total ?? 0) / TOKEN_PAGE_SIZE);
        // One press goes on until something new is there, once around the list at most.
        if (!missing || fresh.length > 0 || reads >= Math.min(round, MAX_TOKEN_READS)) break;
      }
      setTokensFailed(null);
    } catch (err) {
      console.error('Failed to load recovery tokens', err);
      if (mounted.current) setTokensFailed(catalogNow.current.length === 0 ? 'first' : 'more');
    } finally {
      if (mounted.current) setLoadingTokens(false);
    }
  }, [changeCatalog]);
  // How many different tokens are loaded decides whether some are missing, not how far the pages got.
  const tokensMissing = tokenPaging.total === null ? tokenPaging.more : catalog.length < tokenPaging.total;

  useEffect(() => {
    void loadSnapshots();
    void loadTokens(0);
    void refreshArtifacts();
  }, [loadSnapshots, loadTokens, refreshArtifacts]);

  const selectedToken = useMemo(
    () => catalog.find((token) => token.id === selectedTokenId) ?? null,
    [catalog, selectedTokenId]
  );
  // #6496: the snapshot picker's own `snapshots` list already carries the
  // human label (fetched for the create-token dropdown) — reuse it in the
  // detail panel and the tokens table instead of printing the bare snapshot
  // UUID.
  const snapshotLabelById = useMemo(
    () => new Map(snapshots.map((snapshot) => [snapshot.id, snapshot.label ?? null])),
    [snapshots]
  );
  const snapshotLabelFor = useCallback(
    (snapshotId?: string | null) => (snapshotId ? snapshotLabelById.get(snapshotId) ?? null : null),
    [snapshotLabelById]
  );
  const selectedTokenSnapshotLabel = useMemo(
    () => snapshotLabelFor(selectedToken?.snapshotId),
    [selectedToken, snapshotLabelFor]
  );
  const selectedMedia = useMemo(
    () => mediaCatalog.filter((artifact) => artifact.tokenId === selectedTokenId),
    [mediaCatalog, selectedTokenId]
  );

  useEffect(() => {
    // bootMediaCatalog (W04b) is the static, release-built ISO list — it
    // never transitions through pending/building, so only selectedMedia's
    // (bundle) build status needs polling here.
    if (!selectedMedia.some((artifact) => artifact.status === 'pending' || artifact.status === 'building')) {
      return;
    }

    const timer = window.setInterval(() => {
      void refreshArtifacts();
    }, 10000);

    return () => window.clearInterval(timer);
  }, [refreshArtifacts, selectedMedia]);

  useEffect(() => {
    if (!selectedTokenId && catalog.length > 0) {
      setSelectedTokenId(catalog[0].id);
    }
  }, [catalog, selectedTokenId]);

  const filteredTokens = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();

    return [...catalog]
      .filter((token) => {
        const haystack = [
          token.id,
          token.deviceId,
          token.deviceName,
          token.deviceHostname,
          token.snapshotId,
          snapshotLabelFor(token.snapshotId),
          restoreTypeLabel(token.restoreType),
          formatStatusLabel(token.status),
          targetText(token.targetConfig),
        ]
          .filter(Boolean)
          .join('\n')
          .toLowerCase();

        const matchesQuery = normalizedQuery ? haystack.includes(normalizedQuery) : true;
        const matchesStatus = statusFilter === 'all' ? true : token.status === statusFilter;
        const matchesRestoreType =
          restoreTypeFilter === 'all' ? true : token.restoreType === restoreTypeFilter;

        return matchesQuery && matchesStatus && matchesRestoreType;
      })
      .sort((a, b) => {
        const aTime = new Date(a.createdAt ?? 0).getTime();
        const bTime = new Date(b.createdAt ?? 0).getTime();
        return bTime - aTime;
      });
  }, [catalog, query, restoreTypeFilter, snapshotLabelFor, statusFilter]);

  const updateToken = useCallback((id: string, updater: (current: RecoveryTokenRecord) => RecoveryTokenRecord) => {
    changeCatalog((prev) => prev.map((token) => (token.id === id ? updater(token) : token)));
  }, [changeCatalog]);

  const upsertToken = useCallback((token: RecoveryTokenRecord) => {
    changeCatalog((prev) => {
      const existingIndex = prev.findIndex((item) => item.id === token.id);
      if (existingIndex === -1) {
        return [token, ...prev];
      }
      const next = [...prev];
      next[existingIndex] = {
        ...next[existingIndex],
        ...token,
        token: token.token ?? next[existingIndex].token ?? null,
        bootstrapPreview: token.bootstrapPreview ?? next[existingIndex].bootstrapPreview ?? null,
      };
      return next;
    });
    setSelectedTokenId(token.id);
  }, [changeCatalog]);

  // A backup without an integrity attestation gets a recovery token only
  // after the operator confirms it (two-factor when enabled); the server asks.
  const unattestedStepUp = useUnattestedRestoreStepUp();
  // The recovery token is a credential: the server may first ask for a second
  // factor, confirmed once even when the integrity confirmation follows.
  const secondFactor = useSecondFactorStepUp();
  const { run: runWithSecondFactor } = secondFactor;

  const submitCreateToken = useCallback(async (extras: UnattestedRestoreExtras): Promise<boolean> => {
    setError(undefined);
    setErrorReasons([]);
    setTokenMessage(undefined);

    if (!createSnapshotId || !snapshots.some((s) => s.id === createSnapshotId && !isIncomplete(s))) {
      setError('Select a snapshot first.');
      return false;
    }

    const expiresInHours = Number(createExpiresInHours);
    if (!Number.isFinite(expiresInHours) || expiresInHours < 1) {
      setError('Expiration must be at least 1 hour.');
      return false;
    }

    let parsedTargetConfig: Record<string, unknown> | undefined;
    if (createTargetConfig.trim()) {
      try {
        const parsed = JSON.parse(createTargetConfig);
        if (!isRecord(parsed)) {
          throw new Error('Target config must be a JSON object.');
        }
        parsedTargetConfig = parsed;
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Target config must be valid JSON.');
        return false;
      }
    }

    try {
      setCreating(true);
      const outcome = await runWithSecondFactor((secondFactorGrant) => runAction({
        request: () =>
          fetchWithAuth('/backup/bmr/tokens', {
            method: 'POST',
            body: JSON.stringify({
              snapshotId: createSnapshotId,
              restoreType: createRestoreType,
              targetConfig: parsedTargetConfig,
              expiresInHours,
              ...extras,
              ...(secondFactorGrant ? { secondFactorGrant } : {}),
            }),
          }),
        errorFallback: t('recoveryBootstrapTab.failedToCreateRecoveryToken'),
        successMessage: 'Recovery token created.',
        suppressErrorToast: (status, code) =>
          suppressUnattestedRestoreStepUpToast(status, code) || suppressSecondFactorStepUpToast(status, code),
      }));
      if (!outcome.confirmed) return false;
      const data = outcome.value;

      const payload = normalizeApiResponse(data);
      const createdToken = toTokenRecord(payload, {
        restoreType: createRestoreType,
        snapshotId: createSnapshotId,
        targetConfig: parsedTargetConfig ?? null,
        deviceName: snapshots.find((s) => s.id === createSnapshotId)?.deviceName ?? null,
      });

      createdTokens.current += 1;
      requests.changed(createdToken.id);
      upsertToken(createdToken);
      // The new token is the first of the server's list and moves all others by one.
      setTokenPaging((prev) => ({ ...prev, next: prev.next + 1, total: prev.total === null ? null : prev.total + 1 }));
      setTokenMessage('Recovery token created. Copy the CLI command before you leave this page.');
      setCreateTargetConfig('');
      setCreateExpiresInHours('24');
      return true;
    } catch (err) {
      // The API answers 409 with the raw machine token in `error` (e.g.
      // `snapshot_not_bare_metal_restorable`) plus a `reasons` array —
      // the actual "why". Map the known refusal to plain copy and surface
      // the reasons instead of letting the raw code reach the UI verbatim.
      // The confirmation prompt handles a step-up request.
      if (isUnattestedRestoreStepUp(err)) throw err;
      const body = err instanceof ActionError ? err.body : undefined;
      if (isRecord(body) && body.error === 'snapshot_not_bare_metal_restorable') {
        setError("This snapshot can't be used for a bare-metal restore.");
        setErrorReasons(
          Array.isArray(body.reasons) ? body.reasons.filter((r): r is string => typeof r === 'string') : []
        );
      } else {
        setError(err instanceof Error ? err.message : t('recoveryBootstrapTab.failedToCreateRecoveryToken'));
      }
      return false;
    } finally {
      setCreating(false);
    }
  }, [snapshots, createExpiresInHours, createRestoreType, createSnapshotId, createTargetConfig, upsertToken, runWithSecondFactor, requests.changed]);

  const { run: runWithStepUp } = unattestedStepUp;
  const handleCreateToken = useCallback(
    // Every other failure was surfaced by submitCreateToken itself.
    () => runWithStepUp(submitCreateToken).catch(() => undefined),
    [runWithStepUp, submitCreateToken],
  );

  const newestLookup = useRef(0);
  const handleLoadToken = useCallback(async () => {
    const tokenId = loadTokenId.trim();
    if (!tokenId) {
      setError('Enter a token ID to load.');
      return;
    }

    setError(undefined);
    setTokenMessage(undefined);
    const mine = ++newestLookup.current;
    const asked = requests.ask();
    await requests.run('read', tokenId, async () => {
      try {
        const response = await fetchWithAuth(`/backup/bmr/tokens/${encodeURIComponent(tokenId)}`);
        if (!response.ok) {
          const body = await response.json().catch(() => null);
          throw new Error(body?.error ?? t('recoveryBootstrapTab.failedToLoadToken'));
        }
        const payload = normalizeApiResponse(await response.json());
        // A later lookup decides which token is shown.
        if (mine !== newestLookup.current) return;
        const token = toTokenRecord(payload, { id: tokenId });
        if (requests.takes(token.id, asked)) upsertToken(token);
        else setSelectedTokenId(token.id);
        setLoadTokenId((typed) => (typed.trim() === tokenId ? '' : typed));
        setTokenMessage('Recovery token metadata loaded.');
      } catch (err) {
        if (mine !== newestLookup.current) return;
        setError(err instanceof Error ? err.message : t('recoveryBootstrapTab.failedToLoadToken'));
      }
    });
  }, [loadTokenId, upsertToken, requests.ask, requests.run, requests.takes]);

  const handleRefreshToken = useCallback(
    (tokenId: string) => requests.run('read', tokenId, async () => {
      const asked = requests.ask();
      try {
        const response = await fetchWithAuth(`/backup/bmr/tokens/${encodeURIComponent(tokenId)}`);
        if (!response.ok) {
          const body = await response.json().catch(() => null);
          throw new Error(body?.error ?? t('recoveryBootstrapTab.failedToRefreshToken'));
        }
        const payload = normalizeApiResponse(await response.json());
        if (requests.takes(tokenId, asked)) updateToken(tokenId, (current) => toTokenRecord(payload, current));
      } catch (err) {
        setError(err instanceof Error ? err.message : t('recoveryBootstrapTab.failedToRefreshToken'));
      }
    }),
    [updateToken, requests.ask, requests.run, requests.takes]
  );

  const blockMessage = useCallback((reason: TokenBlockReason) => {
    switch (reason) {
      case 'revoked': return t('recoveryBootstrapTab.blocked.revoked');
      case 'expired': return t('recoveryBootstrapTab.blocked.expired');
      case 'used': return t('recoveryBootstrapTab.blocked.used');
      case 'inUse': return t('recoveryBootstrapTab.blocked.inUse');
      case 'snapshotGone': return t('recoveryBootstrapTab.blocked.snapshotGone');
    }
  }, [t]);
  const previewBlockMessage = useCallback((reason: PreviewBlockReason) => {
    if (reason === 'sessionActive') return t('recoveryBootstrapTab.previewUnavailableSessionActive');
    if (reason === 'needsRecoveryHelper') return t('recoveryBootstrapTab.previewUnavailableNeedsRecoveryHelper');
    return blockMessage(reason);
  }, [t, blockMessage]);

  const handlePreviewBootstrap = useCallback(
    async (tokenId: string) => {
      const token = catalog.find((item) => item.id === tokenId);
      if (!token?.token) {
        setError('The plaintext token is only available immediately after creation in this browser session.');
        return;
      }
      // A blocked Preview selects the token instead: its detail pane shows the
      // reason next to the disabled Preview button.
      if (previewBlockReason(token)) {
        setSelectedTokenId(tokenId);
        return;
      }

      const shown = () => catalogNow.current.find((item) => item.id === tokenId);
      await requests.run('preview', tokenId, async () => {
        try {
          setError(undefined);
          // #12566: re-check the token first. A helper may have signed in since
          // this page last loaded it, and a Preview then only spends one of the
          // token's sign-ins without any chance of success.
          const asked = requests.ask();
          const latestResponse = await fetchWithAuth(`/backup/bmr/tokens/${encodeURIComponent(tokenId)}`);
          if (!latestResponse.ok) {
            const body = await latestResponse.json().catch(() => null);
            throw new Error(body?.error ?? t('recoveryBootstrapTab.failedToRefreshToken'));
          }
          const latestPayload = normalizeApiResponse(await latestResponse.json());
          if (requests.takes(tokenId, asked)) updateToken(tokenId, (current) => toTokenRecord(latestPayload, current));
          // What is shown now counts: the token can have been revoked meanwhile.
          const checked = shown();
          if (!checked || previewBlockReason(checked)) {
            setSelectedTokenId(tokenId);
            return;
          }

          const signedIn = requests.ask();
          // runaction-exempt: inline-feedback handler. Failures land in the
          // `error` banner and success in `tokenMessage` below (see catch/finally).
          const response = await fetchWithAuth('/backup/bmr/recover/authenticate', {
            method: 'POST',
            // The preview only reads the bootstrap (it restores nothing), so it
            // reports the integrity protocol the server requires of a client.
            body: JSON.stringify({ token: token.token, integrityProtocolVersion: 2 }),
          });
          if (!response.ok) {
            const body = await response.json().catch(() => null);
            throw new Error(body?.error ?? t('recoveryBootstrapTab.failedToPreviewBootstrap'));
          }

          const payload = normalizeApiResponse(await response.json());
          if (!requests.takes(tokenId, signedIn)) return;
          const authenticatedAt = toText(payload.authenticatedAt, null as unknown as string) || null;
          const bootstrapPreview = isRecord(payload.bootstrap)
            ? (toTokenRecord(payload, token).bootstrapPreview ?? null)
            : token.bootstrapPreview ?? null;
          updateToken(tokenId, (current) => ({
            ...current,
            authenticatedAt: authenticatedAt ?? current.authenticatedAt ?? null,
            bootstrapPreview,
            deviceId: toText(payload.deviceId, current.deviceId ?? ''),
            snapshotId: toText(payload.snapshotId, current.snapshotId ?? ''),
            restoreType: toText(payload.restoreType, current.restoreType ?? 'full'),
            targetConfig: toMaybeRecord(payload.targetConfig) ?? current.targetConfig ?? null,
          }));
          setSelectedTokenId(tokenId);
          setPreviewedTokenIds((prev) => (prev.includes(tokenId) ? prev : [...prev, tokenId]));
          setTokenMessage('Bootstrap preview loaded. The token has been authenticated for the recovery session.');
        } catch (err) {
          setError(err instanceof Error ? err.message : t('recoveryBootstrapTab.failedToPreviewBootstrap'));
        }
      });
    },
    [catalog, updateToken, previewBlockMessage, requests.ask, requests.run, requests.takes]
  );

  // The token the question is about, as it was when asked.
  const [revoking, setRevoking] = useState<RecoveryTokenRecord | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const handleRevoke = async (tokenId: string) => {
    setRevokeBusy(true);
    try {
      await requests.run('revoke', tokenId, () => runAction({
        request: () => fetchWithAuth(`/backup/bmr/tokens/${encodeURIComponent(tokenId)}`, { method: 'DELETE' }),
        errorFallback: t('recoveryBootstrapTab.failedToRevokeToken'),
        successMessage: t('recoveryBootstrapTab.tokenRevoked'),
      }));
      if (!mounted.current) return;
      requests.changed(tokenId);
      revokedHere.current.add(tokenId);
      updateToken(tokenId, (current) => ({ ...current, status: 'revoked' }));
      setMediaCatalog((prev) => prev.map(asRevoked));
      setRevoking(null);
    } catch (err) {
      handleActionError(err, t('recoveryBootstrapTab.failedToRevokeToken'));
    } finally {
      if (mounted.current) setRevokeBusy(false);
    }
  };

  const copyText = useCallback(async (value: string, id: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopyStatusId(id);
      window.setTimeout(() => setCopyStatusId((current) => (current === id ? null : current)), 1500);
    } catch {
      setError(t('recoveryBootstrapTab.failedToCopyToClipboard'));
    }
  }, []);

  const handleCreateBundle = useCallback(async () => {
    if (!selectedToken) {
      setError('Select a recovery token first.');
      return;
    }

    if (bundleBlockReason(selectedToken)) return;

    await requests.run('bundle', selectedToken.id, async () => {
      try {
        setError(undefined);
        // runaction-exempt: inline-feedback handler. Failures land in the
        // `error` banner and success in `tokenMessage` below.
        const response = await fetchWithAuth('/backup/bmr/media', {
          method: 'POST',
          body: JSON.stringify({
            tokenId: selectedToken.id,
            platform: bundlePlatform,
            architecture: bundleArchitecture,
          }),
        });
        if (!response.ok) {
          const body = await response.json().catch(() => null);
          throw new Error(body?.error ?? t('recoveryBootstrapTab.failedToCreateRecoveryBundle'));
        }
        const payload = normalizeApiResponse(await response.json());
        if (isRecord(payload)) {
          const nextArtifact = asRevoked(toMediaRecord(payload));
          setMediaCatalog((prev) => {
            const existing = prev.findIndex((item) => item.id === nextArtifact.id);
            if (existing === -1) return [nextArtifact, ...prev];
            const copy = [...prev];
            copy[existing] = nextArtifact;
            return copy;
          });
        }
        setTokenMessage('Recovery bundle build started.');
        await refreshArtifacts();
      } catch (err) {
        setError(err instanceof Error ? err.message : t('recoveryBootstrapTab.failedToCreateRecoveryBundle'));
      }
    });
  }, [bundleArchitecture, bundlePlatform, refreshArtifacts, selectedToken, requests.run]);

  const handleDownloadBundle = useCallback(async (artifact: RecoveryMediaArtifact) => {
    if (!artifact.downloadPath) return;
    try {
      setLoadingMedia(true);
      setError(undefined);
      const response = await fetchWithAuth(artifact.downloadPath);
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error ?? t('recoveryBootstrapTab.failedToDownloadRecoveryBundle'));
      }
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${artifact.platform}-${artifact.architecture}-recovery-bundle.tar.gz`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('recoveryBootstrapTab.failedToDownloadRecoveryBundle'));
    } finally {
      setLoadingMedia(false);
    }
  }, []);

  const handleDownloadArtifact = useCallback(async (downloadPath: string, fileName: string, failureMessage: string) => {
    try {
      setLoadingMedia(true);
      setError(undefined);
      const response = await fetchWithAuth(downloadPath);
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error ?? failureMessage);
      }
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : failureMessage);
    } finally {
      setLoadingMedia(false);
    }
  }, []);

  // Only before anything was shown. Later the tab stays: a recovery code on it cannot be shown again.
  const [opened, setOpened] = useState(false);
  const firstLoad = !opened && (loadingSnapshots || loadingTokens) && catalog.length === 0 && !tokensFailed;
  useEffect(() => {
    if (!firstLoad) setOpened(true);
  }, [firstLoad]);

  const tokenCount = catalog.length === 0
    ? t('recoveryBootstrapTab.noRecoveryTokensFound')
    : tokensMissing && tokenPaging.total !== null
      ? t('recoveryBootstrapTab.tokensShownOfTotal', { shown: catalog.length, total: tokenPaging.total })
      : t('recoveryBootstrapTab.tokensLoadedCount', { count: catalog.length });

  const selectedCommand = selectedToken?.token
    ? `breeze-backup bmr-recover --token ${selectedToken.token} --server ${selectedToken.bootstrapPreview?.serverUrl ?? getRecoveryServerBase()}`
    : selectedToken?.bootstrapPreview?.commandTemplate ?? null;
  const selectedBootstrap = selectedToken?.bootstrapPreview ?? null;
  const selectedPreviewBlock = selectedToken ? previewBlockReason(selectedToken) : null;
  const selectedBundleBlock = selectedToken ? bundleBlockReason(selectedToken) : null;
  const bundleBlocked = !mayWrite ? t('recoveryBootstrapTab.blocked.bundleRole') : selectedBundleBlock && blockMessage(selectedBundleBlock);
  // The words that the form and the snapshots carry, so that each text names exactly them.
  const typeNames = {
    full: t('recoveryBootstrapTab.full'),
    selective: t('recoveryBootstrapTab.selective'),
    bareMetal: t('recoveryBootstrapTab.bareMetal'),
    mark: t('snapshotBrowser.bareMetalRestorable'),
  };
  const createBlocked = !mayCreate
    ? t('recoveryBootstrapTab.blocked.createRole')
    : createRestoreType === 'bare_metal' && createSnapshot?.bareMetalRestorable === false
      ? t('recoveryBootstrapTab.blocked.type', typeNames)
      : null;

  if (firstLoad) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('recoveryBootstrapTab.loadingRecoveryBootstrapTools')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="rounded-lg border border-warning/30 bg-warning/5 p-5 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="inline-flex items-center gap-2 rounded-md bg-warning/15 px-2 py-0.5 text-xs font-semibold uppercase tracking-wide text-warning-ink">
              <TerminalSquare className="h-3.5 w-3.5" />
              {t('recoveryBootstrapTab.manualRecoveryEnvironment')} </div>
            <h2 className="text-lg font-semibold text-foreground">
              {t('recoveryBootstrapTab.recoveryBootstrap')} <MaturityBadge feature="backup_bare_metal" />
            </h2>
            <p className="max-w-3xl text-sm text-muted-foreground">
              {t('recoveryBootstrapTab.createInspectAuthenticateAndRevokeRecoveryTokensFor')} </p>
          </div>
          <div className="rounded-md border border-border/70 bg-background/70 px-3 py-2 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">{t('recoveryBootstrapTab.cliTemplate')}</p>
            <p className="mt-1 font-mono chart-legend-xs">
              {t('recoveryBootstrapTab.breezeBackupBmrRecoverTokenLtTokenGt')} </p>
          </div>
        </div>
      </div>

      <div data-testid="recovery-ways" className="space-y-3 rounded-lg border bg-card p-4 text-sm">
        <h3 className="font-semibold text-foreground">{t('recoveryBootstrapTab.ways.title')}</h3>
        <dl className="grid gap-4 md:grid-cols-2">
          <div data-testid="recovery-way-code" className="space-y-1">
            {/* Each way carries the name of the form below that starts it. */}
            <dt className="font-medium text-foreground">{t('bareMetalRecovery.title')}</dt>
            <dd className="max-w-prose text-muted-foreground">{t('recoveryBootstrapTab.ways.code')}</dd>
          </div>
          <div data-testid="recovery-way-token" className="space-y-1">
            <dt className="font-medium text-foreground">{t('recoveryBootstrapTab.createRecoveryToken')}</dt>
            <dd className="max-w-prose text-muted-foreground">{t('recoveryBootstrapTab.ways.token')} {t('recoveryBootstrapTab.tokenTypeAdvice', typeNames)}</dd>
          </div>
        </dl>
      </div>

      {secondFactor.prompt}
      {unattestedStepUp.prompt}
      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
          <p>{error}</p>
          {errorReasons.length > 0 && (
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              {errorReasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {tokenMessage && (
        <div className="rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm text-success-ink">
          {tokenMessage}
        </div>
      )}

      <BareMetalRecoveryPanel />

      <div data-testid="recovery-boot-media" className="rounded-lg border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">{t('recoveryBootstrapTab.bootableRecoveryMedia')}</h3>
            <p className="text-xs text-muted-foreground">
              {t('recoveryBootstrapTab.bootableRecoveryMediaDescription')} </p>
          </div>
        </div>

        {bootMediaCatalog && bootMediaCatalog.length > 0 ? (
          <div className="mt-3 grid gap-3">
            {bootMediaCatalog.map((entry) => (
              <div key={`${entry.platform}-${entry.arch}`} className="rounded-md border bg-muted/20 p-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium text-foreground">{entry.filename}</p>
                    <p className="text-xs text-muted-foreground">
                      {entry.platform} / {entry.arch}
                      {entry.version ? ` • v${entry.version}` : ''}
                      {typeof entry.size === 'number' ? ` • ${formatBytes(entry.size)}` : ''}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    {entry.sha256 ? (
                      <button
                        type="button"
                        onClick={() => void copyText(entry.sha256!, `${entry.arch}-boot-checksum`)}
                        className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted"
                      >
                        <Copy className="h-3.5 w-3.5" />
                        {t('recoveryBootstrapTab.copyChecksum')} </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() =>
                        void handleDownloadArtifact(
                          entry.downloadUrl,
                          entry.filename,
                          t('recoveryBootstrapTab.failedToDownloadBootableRecoveryMedia')
                        )
                      }
                      disabled={loadingMedia}
                      className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-60"
                    >
                      {loadingMedia ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <TerminalSquare className="h-3.5 w-3.5" />}
                      {t('recoveryBootstrapTab.downloadIso')} </button>
                  </div>
                </div>
                {entry.sha256 ? (
                  <p className="mt-2 break-all font-mono chart-legend-xs text-muted-foreground">{entry.sha256}</p>
                ) : null}
              </div>
            ))}
          </div>
        ) : bootMediaFailed ? null : (
          <p className="mt-3 text-sm text-muted-foreground">
            {bootMediaCatalog ? t('recoveryBootstrapTab.noBootableRecoveryMediaAvailable') : t('common:stateParts.loading')} </p>
        )}
        {bootMediaFailed && (
          <div className="mt-3">
            <ErrorState
              testId="recovery-boot-media-error"
              title={t('recoveryBootstrapTab.failedToLoadBootableRecoveryMedia')}
              onRetry={() => void refreshArtifacts()}
            />
          </div>
        )}
      </div>

      <div data-testid="recovery-columns" className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)]">
        <div className="space-y-6">
          <div className="rounded-lg border bg-card p-5 shadow-xs">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-foreground">{t('recoveryBootstrapTab.createRecoveryToken')}</h3>
                <p className="text-sm text-muted-foreground">
                  {t('recoveryBootstrapTab.generateANewTokenForASpecificBackup')} </p>
              </div>
            </div>

            <div className="mt-4 grid gap-4 md:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="recovery-bootstrap-snapshot" className="text-xs font-medium text-muted-foreground">
                  {t('recoveryBootstrapTab.snapshot')} </label>
                <select
                  id="recovery-bootstrap-snapshot"
                  value={createSnapshotId}
                  onChange={(e) => setCreateSnapshotId(e.target.value)}
                  disabled={loadingSnapshots || snapshots.length === 0}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                >
                  <option value="">
                    {snapshots.length === 0 && !snapshotsFailed && !loadingSnapshots
                      ? t('recoveryBootstrapTab.noSnapshotsAvailable')
                      : t('bareMetalRecovery.selectSnapshotPlaceholder')}
                  </option>
                  {snapshots.map((snapshot) => (
                      <option key={snapshot.id} value={snapshot.id} disabled={isIncomplete(snapshot)}
                        data-testid={isIncomplete(snapshot) ? 'bootstrap-incomplete-backup' : undefined}>
                        {recoveryOptionLabel(t, snapshot, [
                          snapshot.deviceName,
                          snapshot.label ?? snapshot.id,
                          snapshot.timestamp ? formatDateTime(snapshot.timestamp) : null,
                        ].filter(Boolean).join(' — '))}
                      </option>
                    ))}
                </select>
                {snapshotsFailed && (
                  <ErrorState
                    testId="recovery-snapshots-error"
                    title={t('recoveryBootstrapTab.failedToLoadSnapshots')}
                    onRetry={() => void loadSnapshots()}
                  />
                )}
              </div>

              <div className="space-y-1.5">
                <label htmlFor="recovery-bootstrap-restore-type" className="text-xs font-medium text-muted-foreground">
                  {t('recoveryBootstrapTab.restoreType')} </label>
                <select
                  id="recovery-bootstrap-restore-type"
                  value={createRestoreType}
                  onChange={(e) => setChosenRestoreType(e.target.value)}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                >
                  <option value="bare_metal">{t('recoveryBootstrapTab.bareMetal')}</option>
                  <option value="full">{t('recoveryBootstrapTab.full')}</option>
                  <option value="selective">{t('recoveryBootstrapTab.selective')}</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="recovery-bootstrap-expiry" className="text-xs font-medium text-muted-foreground">
                  {t('recoveryBootstrapTab.expiresInHours')} </label>
                <input
                  id="recovery-bootstrap-expiry"
                  type="number"
                  min={1}
                  max={168}
                  value={createExpiresInHours}
                  onChange={(e) => setCreateExpiresInHours(e.target.value)}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                />
              </div>

              <div className="space-y-1.5 md:col-span-2">
                <label htmlFor="recovery-bootstrap-target-config" className="text-xs font-medium text-muted-foreground">
                  {t('recoveryBootstrapTab.optionalTargetConfigJson')} </label>
                <textarea
                  id="recovery-bootstrap-target-config"
                  value={createTargetConfig}
                  onChange={(e) => setCreateTargetConfig(e.target.value)}
                  placeholder={t('recoveryBootstrapTab.targetpathsNotesOptional')}
                  rows={5}
                  className="w-full rounded-md border bg-background px-3 py-2 text-sm font-mono"
                />
                <p className="text-xs text-muted-foreground">
                  {t('recoveryBootstrapTab.storedOnTheTokenForTheRecoveryAgent')} </p>
              </div>
            </div>

            <div className="mt-4 flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCreateToken()}
                disabled={creating || !createSnapshotId || createBlocked !== null}
                aria-describedby={createBlocked ? 'recovery-create-blocked' : undefined}
                className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
              >
                {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                {t('recoveryBootstrapTab.createToken')} </button>
              <p id="recovery-create-blocked" className="text-xs text-muted-foreground">
                {createBlocked ?? t('recoveryBootstrapTab.thePlaintextTokenIsOnlyReturnedOnceSo')}</p>
            </div>
          </div>

          <div className="rounded-lg border bg-card p-5 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-foreground">{t('recoveryBootstrapTab.bootstrapDetail')}</h3>
                <p className="text-sm text-muted-foreground">
                  {t('recoveryBootstrapTab.showsTheExactCommandBootstrapDataRestoreStatus')} </p>
              </div>
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <ShieldCheck className="h-4 w-4 text-success" />
                {t('recoveryBootstrapTab.authenticationPreviewOnlyNoCompletionCallFromThis')} </div>
            </div>

            {selectedToken ? (
              <div className="mt-4 space-y-4">
                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                  <DetailLine label="Token ID" value={<span className="font-mono text-xs">{selectedToken.id}</span>} />
                  <DetailLine label="Status" value={<span className={cn('inline-flex rounded-full px-2 py-0.5 text-xs font-medium', statusClassName(selectedToken.status))}>{formatStatusLabel(selectedToken.status)}</span>} />
                  <DetailLine label="Session" value={selectedToken.sessionStatus ? formatStatusLabel(selectedToken.sessionStatus) : '-'} />
                  <DetailLine label="Restore type" value={restoreTypeLabel(selectedToken.restoreType)} />
                  <DetailLine label="Snapshot" value={<span className="text-xs">{selectedTokenSnapshotLabel ?? <span className="font-mono">{selectedToken.snapshotId ?? '-'}</span>}</span>} />
                  <DetailLine label="Device" value={<span className="font-mono text-xs">{selectedToken.deviceName ?? selectedToken.deviceId ?? '-'}</span>} />
                  <DetailLine label="Expiry" value={selectedToken.expiresAt ? formatTime(selectedToken.expiresAt) : '-'} />
                  <DetailLine label="Authenticated" value={selectedToken.authenticatedAt ? formatTime(selectedToken.authenticatedAt) : '-'} />
                  <DetailLine label="Completed" value={selectedToken.completedAt ? formatTime(selectedToken.completedAt) : '-'} />
                  <DetailLine label="Used" value={selectedToken.usedAt ? formatTime(selectedToken.usedAt) : '-'} />
                </div>

                <div className="rounded-lg border bg-muted/20 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-semibold text-foreground">{t('recoveryBootstrapTab.exactCliCommand')}</p>
                      <p className="text-xs text-muted-foreground">
                        {t('recoveryBootstrapTab.exactWhenThePlaintextTokenIsKnownIn')} </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {selectedToken.token ? (
                        <>
                          <button
                            type="button"
                            onClick={() => void copyText(buildCliCommand(selectedToken.token!), selectedToken.id)}
                            className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted"
                          >
                            {copyStatusId === selectedToken.id ? (
                              <CheckCircle2 className="h-3.5 w-3.5 text-success" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                            {copyStatusId === selectedToken.id
                              ? t('recoveryBootstrapTab.copied')
                              : t('recoveryBootstrapTab.copyCommand')}
                          </button>
                        </>
                      ) : null}
                      {selectedToken.token ? (
                        <button
                          type="button"
                          onClick={() => void handlePreviewBootstrap(selectedToken.id)}
                          disabled={requests.isRunning('preview', selectedToken.id) || selectedPreviewBlock !== null}
                          title={selectedPreviewBlock ? previewBlockMessage(selectedPreviewBlock) : undefined}
                          className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
                        >
                          {requests.isRunning('preview', selectedToken.id) ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <ClipboardCopy className="h-3.5 w-3.5" />
                          )}
                          {t('recoveryBootstrapTab.previewBootstrapBundle')} </button>
                      ) : null}
                    </div>
                  </div>
                  {/* Not beside a bundle this page's own Preview just loaded. */}
                  {selectedToken.token && selectedPreviewBlock && (selectedPreviewBlock !== 'sessionActive' || !previewedTokenIds.includes(selectedToken.id)) ? (
                    <p data-testid="preview-unavailable-reason" className="mt-2 text-xs text-muted-foreground">
                      {previewBlockMessage(selectedPreviewBlock)}
                    </p>
                  ) : null}

                  {selectedCommand ? (
                    <pre className="mt-3 overflow-x-auto rounded-md border bg-background p-3 font-mono text-xs text-foreground">
                      {selectedCommand}
                    </pre>
                  ) : (
                    <div className="mt-3 rounded-md border border-dashed bg-background/70 p-3 text-sm text-muted-foreground">
                      {t('recoveryBootstrapTab.plaintextTokenUnavailableLoadTheTokenInThis')} </div>
                  )}
                </div>

                <div className="rounded-lg border bg-background/80 p-4">
                  <div className="flex items-center gap-2">
                    <LockKeyhole className="h-4 w-4 text-primary" />
                    <p className="text-sm font-semibold text-foreground">{t('recoveryBootstrapTab.prerequisites')}</p>
                  </div>
                  <ul className="mt-3 space-y-2 text-sm text-muted-foreground">
                    <li>{t('recoveryBootstrapTab.useTheTokenBeforeItExpiresOrIs')}</li>
                    <li>{t('recoveryBootstrapTab.theRecoveryAgentNeedsNetworkReachabilityToThe')}</li>
                    <li>{t('recoveryBootstrapTab.theSnapshotAndDeviceReferencedByTheToken')}</li>
                    <li>{t('recoveryBootstrapTab.bootstrapPreviewAuthenticatesTheTokenSessionAndSurfaces')}</li>
                    <li>{t('recoveryBootstrapTab.recoveryBundlesIncludeTheHelperBinaryAndLaunch')}</li>
                    <li>{t('recoveryBootstrapTab.targetConfigOverridesAreOptionalAndOnlyApply')}</li>
                  </ul>
                </div>

                <div className="rounded-lg border bg-background/80 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-semibold text-foreground">{t('recoveryBootstrapTab.recoveryBundles')}</p>
                      <p className="text-xs text-muted-foreground">
                        {t('recoveryBootstrapTab.buildADownloadableHelperBundleTiedToThis')} </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        aria-label={t('recoveryBootstrapTab.bundlePlatform')}
                        value={bundlePlatform}
                        onChange={(event) => setBundlePlatform(event.target.value)}
                        className="h-9 rounded-md border bg-background px-3 text-xs"
                      >
                        <option value="linux">{t('recoveryBootstrapTab.linux')}</option>
                        <option value="darwin">{t('recoveryBootstrapTab.macos')}</option>
                        <option value="windows">{t('recoveryBootstrapTab.windows')}</option>
                      </select>
                      <select
                        aria-label={t('recoveryBootstrapTab.bundleArchitecture')}
                        value={bundleArchitecture}
                        onChange={(event) => setBundleArchitecture(event.target.value)}
                        className="h-9 rounded-md border bg-background px-3 text-xs"
                      >
                        <option value="amd64">{t('recoveryBootstrapTab.amd64')}</option>
                        <option value="arm64">{t('recoveryBootstrapTab.arm64')}</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => void handleCreateBundle()}
                        disabled={requests.isRunning('bundle', selectedToken.id) || Boolean(bundleBlocked)}
                        aria-describedby={bundleBlocked ? 'recovery-bundle-blocked' : undefined}
                        className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
                      >
                        {requests.isRunning('bundle', selectedToken.id) ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                        {t('recoveryBootstrapTab.createBundle')} </button>
                    </div>
                  </div>

                  {bundleBlocked && (
                    <p id="recovery-bundle-blocked" data-testid="recovery-bundle-blocked" className="mt-2 text-xs text-muted-foreground">
                      {bundleBlocked}
                    </p>
                  )}

                  {selectedMedia.length > 0 ? (
                    <div className="mt-3 grid gap-3">
                      {selectedMedia.map((artifact) => (
                        <div key={artifact.id} className="rounded-md border bg-muted/20 p-3">
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div>
                              <p className="text-sm font-medium text-foreground">{artifact.platform} / {artifact.architecture}</p>
                              <p className="text-xs text-muted-foreground">
                                {formatStatusLabel(artifact.status)}
                                {artifact.completedAt ? ` • ${formatTime(artifact.completedAt)}` : ''}
                              </p>
                            </div>
                            <div className="flex items-center gap-2">
                              {artifact.checksumSha256 ? (
                                <button
                                  type="button"
                                  onClick={() => void copyText(artifact.checksumSha256!, `${artifact.id}-checksum`)}
                                  className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted"
                                >
                                  <Copy className="h-3.5 w-3.5" />
                                  {t('recoveryBootstrapTab.copyChecksum')} </button>
                              ) : null}
                              {artifact.signatureDownloadPath ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleDownloadArtifact(
                                      artifact.signatureDownloadPath!,
                                      `${artifact.platform}-${artifact.architecture}-recovery-bundle.tar.gz.minisig`,
                                      t('recoveryBootstrapTab.failedToDownloadRecoveryBundleSignature')
                                    )
                                  }
                                  disabled={loadingMedia}
                                  className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-60"
                                >
                                  <ShieldCheck className="h-3.5 w-3.5" />
                                  {t('recoveryBootstrapTab.signature')} </button>
                              ) : null}
                              {artifact.downloadPath ? (
                                <button
                                  type="button"
                                  onClick={() => void handleDownloadBundle(artifact)}
                                  disabled={loadingMedia}
                                  className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-60"
                                >
                                  {loadingMedia ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <TerminalSquare className="h-3.5 w-3.5" />}
                                  {t('recoveryBootstrapTab.download')} </button>
                              ) : null}
                            </div>
                          </div>
                          {artifact.checksumSha256 ? (
                            <p className="mt-2 break-all font-mono chart-legend-xs text-muted-foreground">{artifact.checksumSha256}</p>
                          ) : null}
                          {(artifact.signingKeyId || artifact.signedAt || artifact.status === 'legacy_unsigned') ? (
                            <div className="mt-2 space-y-1 chart-legend-xs text-muted-foreground">
                              <p>
                                {t('recoveryBootstrapTab.signing')} {artifact.status === 'legacy_unsigned'
                                  ? 'Unsigned legacy bundle'
                                  : artifact.signatureFormat
                                    ? `${artifact.signatureFormat} via ${artifact.signingKeyId ?? 'unknown key'}`
                                    : 'Pending'}
                              </p>
                              {artifact.signedAt ? <p>{t('recoveryBootstrapTab.signedAt')} {formatTime(artifact.signedAt)}</p> : null}
                            </div>
                          ) : null}
                          {renderTrustMetadata(artifact.metadata, [
                            'helperBinaryVersion',
                            'helperBinaryDigestVerified',
                            'helperBinarySourceType',
                            'helperBinarySourceRef',
                            'helperBinaryManifestVersion',
                          ])}
                        </div>
                      ))}
                    </div>
                  ) : bundlesFailed ? null : (
                    <p className="mt-3 text-sm text-muted-foreground">{t('recoveryBootstrapTab.noRecoveryBundlesHaveBeenCreatedForThis')}</p>
                  )}
                  {bundlesFailed && (
                    <div className="mt-3">
                      <ErrorState
                        testId="recovery-bundles-error"
                        title={t('recoveryBootstrapTab.failedToLoadRecoveryBundles')}
                        onRetry={() => void refreshArtifacts()}
                      />
                    </div>
                  )}
                </div>

                <div className="rounded-lg border bg-background/80 p-4">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-semibold text-foreground">{t('recoveryBootstrapTab.linkedRestoreJobResult')}</p>
                      <p className="text-xs text-muted-foreground">{t('recoveryBootstrapTab.latestRestoreResultLinkedToThisToken')}</p>
                    </div>
                  </div>
                  {restoreFailureReason(selectedToken.restoreResult) ? (
                    <p
                      className="mt-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive-ink"
                      data-testid="recovery-restore-failure-reason"
                    >
                      <span className="font-semibold">Failure reason: </span>
                      {restoreFailureReason(selectedToken.restoreResult)}
                    </p>
                  ) : null}
                  <RestoreResultNotices result={selectedToken.restoreResult} />
                  {selectedToken.restoreJobId || selectedToken.restoreResult || selectedToken.linkedRestoreJob?.status ? (
                    <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                      <DetailLine label="Restore job ID" value={selectedToken.restoreJobId ?? '-'} />
                      <DetailLine label="Restore status" value={selectedToken.linkedRestoreJob?.status ? formatStatusLabel(selectedToken.linkedRestoreJob.status) : '-'} />
                      <DetailLine label="Restored files" value={selectedToken.linkedRestoreJob?.restoredFiles ?? '-'} />
                      <DetailLine
                        label="Restored size"
                        value={
                          typeof selectedToken.linkedRestoreJob?.restoredSize === 'number'
                            ? formatBytes(selectedToken.linkedRestoreJob.restoredSize)
                            : '-'
                        }
                      />
                      <DetailLine label="Completed" value={selectedToken.linkedRestoreJob?.completedAt ? formatTime(selectedToken.linkedRestoreJob.completedAt) : '-'} />
                      <DetailLine label="Restore result" value={<pre className="whitespace-pre-wrap wrap-break-word text-xs text-foreground">{renderJson(selectedToken.restoreResult)}</pre>} />
                    </div>
                  ) : (
                    <p className="mt-3 text-sm text-muted-foreground">{t('recoveryBootstrapTab.noLinkedRestoreJobOrResultHasBeen')}</p>
                  )}
                </div>

                {selectedBootstrap && (selectedBootstrap.providerType || selectedBootstrap.backupConfig || selectedBootstrap.download || selectedBootstrap.snapshot) && (
                  <div className="rounded-lg border bg-muted/20 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <p className="text-sm font-semibold text-foreground">{t('recoveryBootstrapTab.bootstrapBundle')}</p>
                        <p className="text-xs text-muted-foreground">
                          {t('recoveryBootstrapTab.thisIsTheRecoveryBootstrapPayloadReturnedBy')} </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void copyText(renderJson(selectedBootstrap), `${selectedToken.id}-bootstrap`)}
                        className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted"
                      >
                        {copyStatusId === `${selectedToken.id}-bootstrap` ? (
                          <CheckCircle2 className="h-3.5 w-3.5 text-success" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        {copyStatusId === `${selectedToken.id}-bootstrap` ? 'Copied' : 'Copy bundle JSON'}
                      </button>
                    </div>

                    <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                      <DetailLine label="Provider type" value={selectedBootstrap.providerType ?? '-'} />
                      <DetailLine label="Target config" value={<pre className="whitespace-pre-wrap wrap-break-word text-xs">{renderJson(selectedBootstrap.targetConfig)}</pre>} />
                      <DetailLine label="Backup config" value={selectedBootstrap.backupConfig?.name ?? selectedBootstrap.backupConfig?.id ?? '-'} />
                      <DetailLine label="Snapshot label" value={selectedBootstrap.snapshot?.label ?? selectedBootstrap.snapshot?.id ?? '-'} />
                      <DetailLine label="Snapshot time" value={selectedBootstrap.snapshot?.timestamp ? formatTime(selectedBootstrap.snapshot.timestamp) : '-'} />
                      <DetailLine label="Download mode" value={selectedBootstrap.download?.type ?? '-'} />
                      <DetailLine label="Download scope" value={selectedBootstrap.download?.pathPrefix ?? '-'} />
                      <DetailLine label="Access expires" value={selectedBootstrap.download?.expiresAt ? formatTime(selectedBootstrap.download.expiresAt) : 'Requires re-authentication'} />
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="mt-4 rounded-md border border-dashed bg-muted/20 p-4 text-sm text-muted-foreground">
                {t('recoveryBootstrapTab.createOrLoadARecoveryTokenToInspect')} </div>
            )}
          </div>
        </div>

        <div className="space-y-6">
          <div data-testid="recovery-token-lookup" className="rounded-lg border bg-card p-5 shadow-xs">
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold text-foreground">{t('recoveryBootstrapTab.loadTokenById')}</h3>
                  <p className="text-sm text-muted-foreground">
                    {t('recoveryBootstrapTab.lookUpATokenNotInTheList')} </p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleLoadToken()}
                  disabled={requests.isRunning('read', loadTokenId.trim()) || requests.isRunning('preview', loadTokenId.trim())}
                  className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-60"
                >
                  {requests.isRunning('read', loadTokenId.trim()) ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Search className="h-3.5 w-3.5" />
                  )}
                  {t('recoveryBootstrapTab.load')} </button>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="recovery-bootstrap-load-id" className="text-xs font-medium text-muted-foreground">
                  {t('recoveryBootstrapTab.tokenId')} </label>
                <input
                  id="recovery-bootstrap-load-id"
                  value={loadTokenId}
                  onChange={(e) => setLoadTokenId(e.target.value)}
                  placeholder={t('recoveryBootstrapTab.rec')}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm font-mono"
                />
              </div>
            </div>
          </div>

          <div className="rounded-lg border bg-card p-5 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-foreground">{t('recoveryBootstrapTab.filterCatalog')}</h3>
                <p className="text-sm text-muted-foreground">
                  {t('recoveryBootstrapTab.filterTheRecoveryTokenCatalogByStatusRestore')} </p>
              </div>
              <div data-testid="recovery-filter-count" className="text-sm text-muted-foreground">
                {filteredTokens.length} {t('recoveryBootstrapTab.of')} {tokensMissing ? tokenPaging.total ?? catalog.length : catalog.length}
              </div>
            </div>

            <div className="mt-4 grid gap-3">
              <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
                <Search className="h-4 w-4 text-muted-foreground" />
                <label htmlFor="recovery-bootstrap-search" className="sr-only">
                  {t('recoveryBootstrapTab.searchTokens')} </label>
                <input
                  id="recovery-bootstrap-search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('recoveryBootstrapTab.searchTokenSnapshotDevice')}
                  aria-describedby={tokensMissing ? 'recovery-search-cut' : undefined}
                  className="w-full bg-transparent outline-hidden"
                />
              </div>
              {tokensMissing && (
                <p id="recovery-search-cut" data-testid="recovery-search-cut" className="text-xs text-muted-foreground">
                  {t('recoveryBootstrapTab.listIsCut')}
                </p>
              )}

              <div className="grid gap-3 md:grid-cols-2">
                <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
                  <Filter className="h-4 w-4 text-muted-foreground" />
                  <label htmlFor="recovery-bootstrap-status" className="sr-only">
                    {t('recoveryBootstrapTab.filterByStatus')} </label>
                  <select
                    id="recovery-bootstrap-status"
                    value={statusFilter}
                    onChange={(e) => setStatusFilter(e.target.value as TokenStatusFilter)}
                    className="w-full bg-transparent outline-hidden"
                  >
                    <option value="all">{t('recoveryBootstrapTab.allStatuses')}</option>
                    <option value="active">{t('recoveryBootstrapTab.active')}</option>
                    <option value="revoked">{t('recoveryBootstrapTab.revoked')}</option>
                    <option value="expired">{t('recoveryBootstrapTab.expired')}</option>
                    <option value="used">{t('recoveryBootstrapTab.used')}</option>
                    <option value="completed">{t('recoveryBootstrapTab.completed')}</option>
                  </select>
                </div>

                <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
                  <Filter className="h-4 w-4 text-muted-foreground" />
                  <label htmlFor="recovery-bootstrap-type" className="sr-only">
                    {t('recoveryBootstrapTab.filterByRestoreType')} </label>
                  <select
                    id="recovery-bootstrap-type"
                    value={restoreTypeFilter}
                    onChange={(e) => setRestoreTypeFilter(e.target.value as RestoreTypeFilter)}
                    className="w-full bg-transparent outline-hidden"
                  >
                    <option value="all">{t('recoveryBootstrapTab.allRestoreTypes')}</option>
                    <option value="bare_metal">{t('recoveryBootstrapTab.bareMetal')}</option>
                    <option value="full">{t('recoveryBootstrapTab.full')}</option>
                    <option value="selective">{t('recoveryBootstrapTab.selective')}</option>
                  </select>
                </div>
              </div>
            </div>
          </div>

          <div className="rounded-lg border bg-card p-5 shadow-xs">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-base font-semibold text-foreground">{t('recoveryBootstrapTab.tokenCatalog')}</h3>
              <div data-testid="recovery-tokens-count" className="text-xs text-muted-foreground">
                {tokensFailed === 'first' && catalog.length === 0 ? null : tokenCount}
              </div>
            </div>

            {filteredTokens.length === 0 ? (tokensFailed === 'first' && catalog.length === 0 ? null : (
              <div className="mt-4 rounded-md border border-dashed bg-muted/20 p-4 text-sm text-muted-foreground">
                {t('recoveryBootstrapTab.noRecoveryTokensMatchTheCurrentFilters')} </div>
            )) : (
              <div className="mt-4 overflow-x-auto">
                {!mayWrite && (
                  <p id="recovery-revoke-blocked" className="mb-3 text-xs text-muted-foreground">{t('recoveryBootstrapTab.blocked.revokeRole')}</p>
                )}
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left text-xs text-muted-foreground">
                      <th className="pb-2 pr-4 font-medium">{t('recoveryBootstrapTab.token')}</th>
                      <th className="pb-2 pr-4 font-medium">{t('recoveryBootstrapTab.status')}</th>
                      <th className="pb-2 pr-4 font-medium">{t('recoveryBootstrapTab.type')}</th>
                      <th className="pb-2 pr-4 font-medium">{t('recoveryBootstrapTab.snapshot')}</th>
                      <th className="pb-2 pr-4 font-medium">{t('recoveryBootstrapTab.expires')}</th>
                      <th className="pb-2 font-medium">{t('recoveryBootstrapTab.actions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredTokens.map((token) => {
                      const active = token.id === selectedTokenId;
                      const target = targetText(token.targetConfig);
                      const previewBlock = previewBlockReason(token);
                      const canPreview = Boolean(token.token) && previewBlock === null;
                      return (
                        <tr
                          key={token.id}
                          className={cn('border-b last:border-0 transition-colors', active && 'bg-primary/5')}
                          onClick={() => setSelectedTokenId(token.id)}
                        >
                          <td className="py-3 pr-4">
                            <div className="space-y-1">
                              <p className="font-mono text-xs text-foreground">{token.id}</p>
                              {token.deviceId ? (
                                // Sized and toned like the id line it sits in.
                                <DeviceCell
                                  device={{ id: token.deviceId, name: token.deviceName ?? token.deviceId, hostname: token.deviceHostname }}
                                  showOrg={false}
                                  className="[&_.text-sm]:text-xs [&_.text-sm]:font-normal [&_a]:text-muted-foreground"
                                />
                              ) : (
                                <p className="text-xs text-muted-foreground">-</p>
                              )}
                              {target && (
                                <p className="line-clamp-3 max-w-64 wrap-anywhere text-xs text-muted-foreground" title={target} data-testid={`recovery-token-target-${token.id}`}>
                                  {t('recoveryBootstrapTab.targetLine', { target })}
                                </p>
                              )}
                            </div>
                          </td>
                          <td className="py-3 pr-4">
                            <span className={cn('inline-flex rounded-full px-2 py-0.5 text-xs font-medium', statusClassName(token.status))}>
                              {formatStatusLabel(token.status)}
                            </span>
                          </td>
                          <td className="py-3 pr-4 text-muted-foreground">
                            {restoreTypeLabel(token.restoreType)}
                          </td>
                          <td className="py-3 pr-4 text-muted-foreground">
                            <div className="space-y-1">
                              {snapshotLabelFor(token.snapshotId) ? (
                                <p className="text-xs text-foreground">{snapshotLabelFor(token.snapshotId)}</p>
                              ) : (
                                <p className="font-mono text-xs text-foreground">{token.snapshotId ?? '-'}</p>
                              )}
                              <p className="chart-legend-xs">{token.createdAt ? formatTime(token.createdAt) : '-'}</p>
                            </div>
                          </td>
                          <td className="py-3 pr-4 text-muted-foreground">
                            {token.expiresAt ? formatTime(token.expiresAt) : '-'}
                          </td>
                          <td className="py-3">
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setSelectedTokenId(token.id);
                                }}
                                className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
                              >
                                <Server className="h-3.5 w-3.5" />
                                {t('recoveryBootstrapTab.view')} </button>
                              <button
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  void handleRefreshToken(token.id);
                                }}
                                disabled={requests.isRunning('read', token.id) || requests.isRunning('preview', token.id)}
                                className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-60"
                              >
                                {requests.isRunning('read', token.id) ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <RefreshCw className="h-3.5 w-3.5" />
                                )}
                                {t('recoveryBootstrapTab.refresh')} </button>
                              <button
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  void handlePreviewBootstrap(token.id);
                                }}
                                disabled={!canPreview || requests.isRunning('preview', token.id) || requests.isRunning('revoke', token.id)}
                                className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-60"
                                title={previewBlock
                                  ? previewBlockMessage(previewBlock)
                                  : token.token ? 'Preview bootstrap bundle' : 'Plaintext token unavailable'}
                              >
                                {requests.isRunning('preview', token.id) ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <ClipboardCopy className="h-3.5 w-3.5" />
                                )}
                                {t('recoveryBootstrapTab.preview')} </button>
                              <button
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setRevoking(token);
                                }}
                                disabled={!mayWrite || token.status === 'revoked' || requests.isRunning('revoke', token.id)}
                                aria-describedby={mayWrite ? undefined : 'recovery-revoke-blocked'}
                                className="inline-flex items-center gap-1 rounded-md border border-destructive/30 px-2 py-1 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-60"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                {t('recoveryBootstrapTab.revoke')} </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {tokensFailed ? (
              <div className="mt-4">
                <ErrorState
                  testId="recovery-tokens-error"
                  title={tokensFailed === 'first'
                    ? t('recoveryBootstrapTab.failedToLoadRecoveryTokens')
                    : t('recoveryBootstrapTab.failedToLoadMoreTokens')}
                  onRetry={() => void loadTokens(tokenPaging.next)}
                />
              </div>
            ) : tokensMissing ? (
              <div data-testid="recovery-tokens-cut" className="mt-4 flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
                <p>{t('recoveryBootstrapTab.moreTokensExist')}</p>
                <button
                  type="button"
                  onClick={() => void loadTokens(tokenPaging.next)}
                  disabled={loadingTokens}
                  className="rounded-md border px-3 py-1.5 font-medium text-foreground hover:bg-muted disabled:opacity-60"
                >
                  {t('recoveryBootstrapTab.loadMoreTokens')}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={revoking !== null}
        // While the request runs the question stays, so its answer never closes the one for another token.
        onClose={() => { if (!revokeBusy) setRevoking(null); }}
        onConfirm={() => revoking && void handleRevoke(revoking.id)}
        isLoading={revokeBusy}
        title={revoking ? t('recoveryBootstrapTab.revokeTokenTitle', {
          device: revoking.deviceName ?? revoking.deviceId ?? t('bareMetalRecovery.subject.deviceUnknown'),
        }) : ''}
        message={revoking ? t('recoveryBootstrapTab.revokeTokenConfirm', { id: revoking.id }) : ''}
        confirmLabel={t('recoveryBootstrapTab.revoke')}
        confirmTestId="recovery-token-revoke-confirm"
        dialogTestId="recovery-token-revoke-dialog"
      />

      <div className="rounded-lg border border-border/70 bg-muted/10 p-4 text-sm text-muted-foreground">
        <div className="flex items-start gap-3">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div className="space-y-1">
            <p className="font-medium text-foreground">{t('recoveryBootstrapTab.plaintextTokenHandling')}</p>
            <p>
              {t('recoveryBootstrapTab.theServerNeverReShowsThePlaintextToken')} </p>
          </div>
        </div>
      </div>
    </div>
  );
}
