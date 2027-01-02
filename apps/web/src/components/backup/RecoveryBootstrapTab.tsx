import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCopy,
  Copy,
  Loader2,
  LockKeyhole,
  Plus,
  Search,
  ShieldCheck,
  TerminalSquare,
} from 'lucide-react';
import { usePermissions } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, handleActionError, mayHaveHappened, runAction } from '../../lib/runAction';
import { scrollWithinNearest } from '../../lib/scrollWithin';
import { useHashParam } from '../../lib/useHashParam';
import { parseListHash } from '../shared/list/useListHashState';
import { showToast } from '../shared/Toast';
import {
  isUnattestedRestoreStepUp,
  suppressUnattestedRestoreStepUpToast,
  useUnattestedRestoreStepUp,
  type UnattestedRestoreExtras,
} from './useUnattestedRestoreStepUp';
import { suppressSecondFactorStepUpToast, useSecondFactorStepUp } from '../shared/useSecondFactorStepUp';
import { formatBytes, formatTime } from './backupDashboardHelpers';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { SNAPSHOT_TIME } from './snapshotCards';
import { useOrgScope } from '@/hooks/useOrgScope';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import BareMetalRecoveryPanel from './BareMetalRecoveryPanel';
import RestoreResultNotices, { isAdvisoryRestoreWarning } from './RestoreResultNotices';
import { isIncomplete, recoveryOptionLabel } from './snapshotCoverage';
import { buildSnapshotHash } from './snapshotAddress';
import { DeviceNameLink } from './DeviceNameLink';
import HashLink from '../shared/HashLink';
import { useTokenRequests } from './useTokenRequests';
import { useTranslation } from 'react-i18next';
import MaturityBadge from '../shared/MaturityBadge';
import '@/lib/i18n';
import {
  bundleBlockReason, bundleStatusLabel, isRecord, previewBlockReason, renderJson, restoreStatusLabel, restoreTypeLabel, sessionStatusLabel,
  signedInToken, statusClassName,
  tokenStatus, tokenStatusLabel, toText,
  type BootstrapConfig, type BootstrapDownload, type BootstrapSnapshot, type LinkedRestoreJob, type PreviewBlockReason,
  type RecoveryBootstrapPreview, type RecoveryTokenRecord, type RecoveryTokenRestoreType, type TokenBlockReason,
} from './recoveryTokens';
import { LinkNotFound, useLinkNotFound } from './LinkNotFound';
import { RecoveryTokenList, toRow, TOKENS_HASH_PREFIX } from './RecoveryTokenList';
import { matchesRecoveryToken } from './recoveryTokenFilter';
import { useLinkedToken, type LinkedTokenRead } from './useLinkedToken';

type SnapshotSummary = {
  coverageKind: string;
  /** What the server says of it; undefined when the answer does not say. */
  bareMetalRestorable?: boolean;
  id: string;
  label?: string | null;
  deviceName?: string | null;
  timestamp?: string | null;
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

// Earlier versions kept the token list in the browser. It is removed on load.
const LEGACY_STORAGE_KEY = 'breeze-backup-recovery-bootstrap-catalog';
const TOKEN_PAGE_SIZE = 100;
/** The most pages that one press of "Load more" reads while they bring nothing new. */
const MAX_TOKEN_READS = 10;

/** Whether the loaded tokens fill the page that the address names, counted with its search and filters. */
function fillsNamedPage(tokens: RecoveryTokenRecord[], snapshotLabelFor: (id?: string | null) => string | null): boolean {
  const { page, pageSize, search, filter } = parseListHash(window.location.hash, { hashPrefix: TOKENS_HASH_PREFIX });
  if (page === 1) return true;
  const wanted = page * (pageSize ?? 50);
  const shown = tokens.filter((token) => matchesRecoveryToken(toRow(token, snapshotLabelFor(token.snapshotId)), { search, filter }));
  return shown.length >= wanted;
}

/** No answer came, or the server broke off: the caller says what is not known. */
const suppressNoAnswer = (status: number) => status === 0 || status >= 500;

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

function toNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toMaybeRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function TrustMetadata({ metadata }: { metadata: Record<string, unknown> | null | undefined }) {
  const { t } = useTranslation('backup');
  const yesOrNo = (value: unknown) => (value === true ? t('recoveryBootstrapTab.helper.yes') : value === false ? t('recoveryBootstrapTab.helper.no') : value);
  const rows: Array<[label: string, value: unknown]> = [
    [t('recoveryBootstrapTab.helper.version'), metadata?.helperBinaryVersion],
    [t('recoveryBootstrapTab.helper.digestVerified'), yesOrNo(metadata?.helperBinaryDigestVerified)],
    [t('recoveryBootstrapTab.helper.sourceType'), metadata?.helperBinarySourceType],
    [t('recoveryBootstrapTab.helper.source'), metadata?.helperBinarySourceRef],
    [t('recoveryBootstrapTab.helper.manifestVersion'), metadata?.helperBinaryManifestVersion],
  ];
  const known = rows.filter(([, value]) => value != null && value !== '');
  if (known.length === 0) return null;

  return (
    <div className="mt-2 space-y-1 chart-legend-xs text-muted-foreground">
      {known.map(([label, value]) => (
        <p key={label}>
          {label}: <span className="break-all font-mono">{typeof value === 'string' ? value : JSON.stringify(value)}</span>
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
  // Only a component that is still shown takes an answer: the organization in
  // view can change while a read is under way.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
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
  // The first read of the list has ended, whether it came through or not.
  const [tokensOpened, setTokensOpened] = useState(false);
  const [snapshotsFailed, setSnapshotsFailed] = useState(false);
  const [mediaCatalog, setMediaCatalog] = useState<RecoveryMediaArtifact[]>([]);
  // null until the server has answered: only then can the list be called empty.
  const [bootMediaCatalog, setBootMediaCatalog] = useState<RecoveryMediaCatalogEntry[] | null>(null);
  const [bundlesFailed, setBundlesFailed] = useState(false);
  const [bootMediaFailed, setBootMediaFailed] = useState(false);
  // The token whose details are open. The address holds its ID, never its plaintext.
  const [openTokenId, setOpenTokenId] = useHashParam(`${TOKENS_HASH_PREFIX}.open`);
  // Without a chosen one the details show the first of the list.
  const selectedTokenId = openTokenId || (catalog[0]?.id ?? '');
  // An answer that comes after the tab was left must not write into the address of the next one.
  const opens = useRef(0);
  const openToken = useCallback((id: string) => {
    if (!mounted.current) return;
    opens.current += 1;
    setOpenTokenId(id);
  }, [setOpenTokenId]);
  // Back and a link open a token as well.
  useEffect(() => {
    opens.current += 1;
  }, [openTokenId]);
  /** Call when a request starts. Its end opens the token only when none was opened since; returns whether it did. */
  const openLater = useCallback(() => {
    const before = opens.current;
    return (id: string): boolean => {
      if (opens.current !== before) return false;
      openToken(id);
      return true;
    };
  }, [openToken]);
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
  // Resolves to whether the bundles were read.
  const refreshArtifacts = useCallback(async (): Promise<boolean> => {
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
    if (!mounted.current || mine !== newestArtifacts.current) return bundles !== null;
    setBundlesFailed(bundles === null);
    if (bundles) setMediaCatalog(bundles.map(toMediaRecord).map(asRevoked));
    setBootMediaFailed(bootMedia === null);
    if (bootMedia) setBootMediaCatalog(bootMedia.map(toMediaCatalogEntry));
    return bundles !== null;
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

  // The names of the snapshots so far, for a read that ends later than the render it began in.
  const snapshotLabelNow = useRef<(id?: string | null) => string | null>(() => null);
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
        if (!missing || (fresh.length > 0 && fillsNamedPage(catalogNow.current, (id) => snapshotLabelNow.current(id))) || reads >= Math.min(round, MAX_TOKEN_READS)) break;
      }
      setTokensFailed(null);
    } catch (err) {
      console.error('Failed to load recovery tokens', err);
      if (mounted.current) setTokensFailed(catalogNow.current.length === 0 ? 'first' : 'more');
    } finally {
      if (mounted.current) {
        setLoadingTokens(false);
        setTokensOpened(true);
      }
    }
  }, [changeCatalog]);
  // How many different tokens are loaded decides whether some are missing, not how far the pages got.
  // While the first read has failed, any token shown came from elsewhere: a link, a lookup or the form.
  const tokensMissing = tokensFailed === 'first' ? catalog.length > 0 : tokenPaging.total === null ? tokenPaging.more : catalog.length < tokenPaging.total;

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
  snapshotLabelNow.current = snapshotLabelFor;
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
      setError(t('recoveryBootstrapTab.selectSnapshotFirst'));
      return false;
    }

    const expiresInHours = Number(createExpiresInHours);
    if (!Number.isFinite(expiresInHours) || expiresInHours < 1) {
      setError(t('recoveryBootstrapTab.expiryTooShort'));
      return false;
    }

    let parsedTargetConfig: Record<string, unknown> | undefined;
    if (createTargetConfig.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(createTargetConfig);
      } catch {
        setError(t('recoveryBootstrapTab.targetConfigNotJson'));
        return false;
      }
      if (!isRecord(parsed)) {
        setError(t('recoveryBootstrapTab.targetConfigNotObject'));
        return false;
      }
      parsedTargetConfig = parsed;
    }

    const openAtEnd = openLater();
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
        successMessage: t('recoveryBootstrapTab.tokenCreated'),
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
      const isOpen = openAtEnd(createdToken.id);
      // The new token is the first of the server's list and moves all others by one.
      setTokenPaging((prev) => ({ ...prev, next: prev.next + 1, total: prev.total === null ? null : prev.total + 1 }));
      setTokenMessage(isOpen
        ? t('recoveryBootstrapTab.createdCopyNow')
        : t('recoveryBootstrapTab.createdNotOpened', { id: createdToken.id }));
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
        setError(t('recoveryBootstrapTab.notBareMetalRestorable'));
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
  }, [t, snapshots, createExpiresInHours, createRestoreType, createSnapshotId, createTargetConfig, upsertToken, openLater, runWithSecondFactor, requests.changed]);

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
      setError(t('recoveryBootstrapTab.enterTokenId'));
      return;
    }

    setError(undefined);
    setTokenMessage(undefined);
    const mine = ++newestLookup.current;
    const asked = requests.ask();
    const openAtEnd = openLater();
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
        openAtEnd(token.id);
        setLoadTokenId((typed) => (typed.trim() === tokenId ? '' : typed));
        setTokenMessage(t('recoveryBootstrapTab.tokenLoaded'));
      } catch (err) {
        if (mine !== newestLookup.current) return;
        setError(err instanceof Error ? err.message : t('recoveryBootstrapTab.failedToLoadToken'));
      }
    });
  }, [t, loadTokenId, upsertToken, openLater, requests.ask, requests.run, requests.takes]);

  // Once the organization in view has changed, an action of the former one says nothing more.
  const say = useCallback((toast: Parameters<typeof showToast>[0]) => {
    if (mounted.current) showToast(toast);
  }, []);
  const sayFailed = useCallback((err: unknown, fallback: string) => {
    if (mounted.current) handleActionError(err, fallback);
  }, []);
  const gone = useCallback(() => !mounted.current, []);
  const goneOrNoAnswer = useCallback((status: number) => !mounted.current || suppressNoAnswer(status), []);

  const handleRefreshToken = useCallback(
    (tokenId: string) => requests.run('read', tokenId, async () => {
      const asked = requests.ask();
      const errorFallback = t('recoveryBootstrapTab.failedToRefreshToken');
      try {
        const payload = normalizeApiResponse(await runAction({
          request: () => fetchWithAuth(`/backup/bmr/tokens/${encodeURIComponent(tokenId)}`),
          errorFallback,
          suppressErrorToast: gone,
        }));
        if (payload.id !== tokenId) throw new Error('The answer is not about this token');
        if (!mounted.current || !requests.takes(tokenId, asked)) return;
        updateToken(tokenId, (current) => toTokenRecord(payload, current));
        const status = tokenStatusLabel(tokenStatus(toTokenRecord(payload)));
        say({ type: 'success', message: t('recoveryBootstrapTab.tokenRefreshed', { id: tokenId, status }) });
      } catch (err) {
        sayFailed(err, errorFallback);
      }
    }),
    [t, updateToken, requests.ask, requests.run, requests.takes]
  );

  /** Reads the token after a request without an answer. Null when it could not be read either. */
  const readAgain = useCallback(async (tokenId: string): Promise<RecoveryTokenRecord | null> => {
    const asked = requests.ask();
    try {
      const response = await fetchWithAuth(`/backup/bmr/tokens/${encodeURIComponent(tokenId)}`);
      if (!response.ok) return null;
      const payload = normalizeApiResponse(await response.json());
      if (payload.id !== tokenId) return null;
      if (mounted.current && requests.takes(tokenId, asked)) updateToken(tokenId, (current) => toTokenRecord(payload, current));
      return toTokenRecord(payload);
    } catch (err) {
      console.error('Failed to read a recovery token again', err);
      return null;
    }
  }, [updateToken, requests.ask, requests.takes]);

  const readLinkedToken = useCallback(async (tokenId: string): Promise<LinkedTokenRead> => {
    const asked = requests.ask();
    try {
      const response = await fetchWithAuth(`/backup/bmr/tokens/${encodeURIComponent(tokenId)}`);
      if ([400, 403, 404].includes(response.status)) return 'missing';
      if (!response.ok) return 'failed';
      const token = toTokenRecord(normalizeApiResponse(await response.json()));
      if (!token.id) return 'failed';
      if (mounted.current && requests.takes(token.id, asked)) {
        changeCatalog((prev) => (prev.some((item) => item.id === token.id) ? prev : [...prev, token]));
      }
      return 'found';
    } catch (err) {
      console.error('Failed to load the recovery token of a link', err);
      return 'failed';
    }
  }, [changeCatalog, requests.ask, requests.takes]);
  const linkedToken = useLinkedToken({ id: openTokenId, loaded: selectedToken !== null, ready: tokensOpened, read: readLinkedToken });
  const [linkNotFound, dismissLinkNotFound] = useLinkNotFound({
    id: openTokenId, found: openTokenId !== '' && selectedToken !== null, listed: linkedToken.state === 'missing', clear: useCallback(() => setOpenTokenId(''), [setOpenTokenId]),
  });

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
        say({ type: 'error', message: t('recoveryBootstrapTab.blocked.noPlaintext') });
        return;
      }
      // A blocked Preview selects the token instead: its detail pane shows the
      // reason next to the disabled Preview button.
      const blocked = previewBlockReason(token);
      if (blocked) {
        openToken(tokenId);
        say({ type: 'warning', message: previewBlockMessage(blocked) });
        return;
      }

      const openAtEnd = openLater();
      const shown = () => catalogNow.current.find((item) => item.id === tokenId);
      await requests.run('preview', tokenId, async () => {
        const errorFallback = t('recoveryBootstrapTab.failedToPreviewBootstrap');
        let signingIn = false;
        try {
          // #12566: re-check the token first. A helper may have signed in since
          // this page last loaded it, and a Preview then only spends one of the
          // token's sign-ins without any chance of success.
          const asked = requests.ask();
          const latestPayload = normalizeApiResponse(await runAction({
            request: () => fetchWithAuth(`/backup/bmr/tokens/${encodeURIComponent(tokenId)}`),
            errorFallback: t('recoveryBootstrapTab.failedToRefreshToken'),
            suppressErrorToast: gone,
          }));
          if (latestPayload.id !== tokenId) throw new Error('The answer is not about this token');
          if (!mounted.current) return;
          if (requests.takes(tokenId, asked)) updateToken(tokenId, (current) => toTokenRecord(latestPayload, current));
          // What is shown now counts: the token can have been revoked meanwhile.
          const checked = shown();
          const nowBlocked = checked && previewBlockReason(checked);
          if (!checked || nowBlocked) {
            openAtEnd(tokenId);
            if (nowBlocked) say({ type: 'warning', message: previewBlockMessage(nowBlocked) });
            return;
          }

          const signedIn = requests.ask();
          signingIn = true;
          const payload = normalizeApiResponse(await runAction({
            request: () => fetchWithAuth('/backup/bmr/recover/authenticate', {
              method: 'POST',
              // The preview only reads the bootstrap (it restores nothing), so it
              // reports the integrity protocol the server requires of a client.
              body: JSON.stringify({ token: token.token, integrityProtocolVersion: 2 }),
            }),
            errorFallback,
            // The token signs in here, not the person: a 401 is its refusal, with the reason.
            treatUnauthorizedAsError: true,
            suppressErrorToast: goneOrNoAnswer,
          }));
          // An answer that cannot be read leaves open whether the token signed in.
          if (!isRecord(payload.bootstrap)) throw new Error('The answer holds no bootstrap');
          if (!mounted.current || !requests.takes(tokenId, signedIn)) return;
          const authenticatedAt = toText(payload.authenticatedAt, null as unknown as string) || null;
          const bootstrapPreview = toTokenRecord(payload, token).bootstrapPreview ?? null;
          updateToken(tokenId, (current) => ({
            ...signedInToken(current),
            authenticatedAt: authenticatedAt ?? current.authenticatedAt ?? null,
            bootstrapPreview,
            deviceId: toText(payload.deviceId, current.deviceId ?? ''),
            snapshotId: toText(payload.snapshotId, current.snapshotId ?? ''),
            restoreType: toText(payload.restoreType, current.restoreType ?? 'full'),
            targetConfig: toMaybeRecord(payload.targetConfig) ?? current.targetConfig ?? null,
          }));
          openAtEnd(tokenId);
          setPreviewedTokenIds((prev) => (prev.includes(tokenId) ? prev : [...prev, tokenId]));
          say({ type: 'success', message: t('recoveryBootstrapTab.previewLoaded') });
        } catch (err) {
          if (!signingIn || !mayHaveHappened(err)) {
            sayFailed(err, errorFallback);
            return;
          }
          await readAgain(tokenId);
          say({ type: 'warning', message: t('recoveryBootstrapTab.previewUnknown', { id: tokenId }) });
        }
      });
    },
    [catalog, t, updateToken, openToken, openLater, readAgain, previewBlockMessage, requests.ask, requests.run, requests.takes]
  );

  const takeRevoked = (tokenId: string) => {
    requests.changed(tokenId);
    revokedHere.current.add(tokenId);
    updateToken(tokenId, (current) => ({ ...current, status: 'revoked' }));
    setMediaCatalog((prev) => prev.map(asRevoked));
  };
  /** Whether the question is answered: it stays open when the server refused. */
  const handleRevoke = async (tokenId: string): Promise<boolean> => {
    const errorFallback = t('recoveryBootstrapTab.failedToRevokeToken');
    try {
      const answer = normalizeApiResponse(await requests.run('revoke', tokenId, () => runAction({
        request: () => fetchWithAuth(`/backup/bmr/tokens/${encodeURIComponent(tokenId)}`, { method: 'DELETE' }),
        errorFallback,
        suppressErrorToast: goneOrNoAnswer,
      })));
      // Any other answer leaves open whether the token was revoked.
      if (answer.id !== tokenId || answer.status !== 'revoked') throw new Error('The answer does not say that the token is revoked');
      if (mounted.current) takeRevoked(tokenId);
      say({ type: 'success', message: t('recoveryBootstrapTab.tokenRevoked') });
      return true;
    } catch (err) {
      if (!mayHaveHappened(err)) {
        sayFailed(err, errorFallback);
        return false;
      }
      const now = await readAgain(tokenId);
      if (!mounted.current) return true;
      if (now?.status === 'revoked') {
        takeRevoked(tokenId);
        say({ type: 'success', message: t('recoveryBootstrapTab.tokenRevoked') });
      } else {
        say({
          type: 'warning',
          message: now
            ? t('recoveryBootstrapTab.revokeUnknown', { id: tokenId })
            : t('recoveryBootstrapTab.revokeUnknownUnread', { id: tokenId }),
        });
      }
      return true;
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
      setError(t('recoveryBootstrapTab.selectTokenFirst'));
      return;
    }

    if (bundleBlockReason(selectedToken)) return;

    await requests.run('bundle', selectedToken.id, async () => {
      const errorFallback = t('recoveryBootstrapTab.failedToCreateRecoveryBundle');
      try {
        const payload = normalizeApiResponse(await runAction({
          request: () => fetchWithAuth('/backup/bmr/media', {
            method: 'POST',
            body: JSON.stringify({
              tokenId: selectedToken.id,
              platform: bundlePlatform,
              architecture: bundleArchitecture,
            }),
          }),
          errorFallback,
          suppressErrorToast: goneOrNoAnswer,
        }));
        if (!payload.id) throw new Error('The answer holds no bundle');
        if (!mounted.current) return;
        const nextArtifact = asRevoked(toMediaRecord(payload));
        // The server answers with the bundle that is there, if it is ready or on its way.
        const isReady = payload.status === 'ready_signed' || payload.status === 'legacy_unsigned';
        say({ type: 'success', message: isReady ? t('recoveryBootstrapTab.bundleReady') : t('recoveryBootstrapTab.bundleStarted') });
        setMediaCatalog((prev) => {
          const existing = prev.findIndex((item) => item.id === nextArtifact.id);
          if (existing === -1) return [nextArtifact, ...prev];
          const copy = [...prev];
          copy[existing] = nextArtifact;
          return copy;
        });
        await refreshArtifacts();
      } catch (err) {
        if (!mayHaveHappened(err)) {
          sayFailed(err, errorFallback);
          return;
        }
        const read = await refreshArtifacts();
        if (!mounted.current) return;
        say({
          type: 'warning',
          message: read ? t('recoveryBootstrapTab.bundleUnknown') : t('recoveryBootstrapTab.bundleUnknownUnread'),
        });
      }
    });
  }, [t, bundleArchitecture, bundlePlatform, refreshArtifacts, selectedToken, requests.run]);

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

  const loadMoreTokens = () => void loadTokens(tokenPaging.next);
  const details = useRef<HTMLDivElement>(null);
  /** The details stand below the list: a person who asks for them is taken there. */
  const showDetails = (id: string) => {
    openToken(id);
    if (!details.current) return;
    scrollWithinNearest(details.current, { block: 'start' });
    details.current.focus({ preventScroll: true });
  };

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
                          snapshot.timestamp ? formatDateTime(snapshot.timestamp, SNAPSHOT_TIME) : null,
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
                className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-60"
              >
                {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                {t('recoveryBootstrapTab.createToken')} </button>
              <p id="recovery-create-blocked" className="text-xs text-muted-foreground">
                {createBlocked ?? t('recoveryBootstrapTab.thePlaintextTokenIsOnlyReturnedOnceSo')}</p>
            </div>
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
        </div>
      </div>

      <div className="space-y-6">
        <RecoveryTokenList
          tokens={catalog}
          total={tokenPaging.total}
          missing={tokensMissing}
          opening={!tokensOpened}
          loading={loadingTokens}
          failed={tokensFailed}
          onLoadMore={loadMoreTokens}
          openId={selectedTokenId}
          onOpen={showDetails}
          snapshotLabelFor={snapshotLabelFor}
          requests={requests}
          mayWrite={mayWrite}
          onRefresh={handleRefreshToken}
          onPreview={handlePreviewBootstrap}
          previewBlockMessage={previewBlockMessage}
          onRevoke={handleRevoke}
        />

        {linkNotFound && (
          <LinkNotFound text={t('recoveryBootstrapTab.linkedTokenNotFound')} onClose={dismissLinkNotFound} testId="recovery-linked-token-not-found" />
        )}

        <div ref={details} tabIndex={-1} role="region" aria-labelledby="recovery-token-details-title" data-testid="recovery-token-details" className="focus:outline-hidden">
          <div className="rounded-lg border bg-card p-5 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 id="recovery-token-details-title" className="text-base font-semibold text-foreground">{t('recoveryBootstrapTab.bootstrapDetail')}</h3>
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
                  <DetailLine label={t('recoveryBootstrapTab.tokenId')} value={<span className="font-mono text-xs">{selectedToken.id}</span>} />
                  <DetailLine label={t('recoveryBootstrapTab.status')} value={<span className={cn('inline-flex rounded-full px-2 py-0.5 text-xs font-medium', statusClassName(tokenStatus(selectedToken)))}>{tokenStatusLabel(tokenStatus(selectedToken))}</span>} />
                  <DetailLine label={t('recoveryBootstrapTab.detail.session')} value={selectedToken.sessionStatus ? sessionStatusLabel(selectedToken.sessionStatus) : '-'} />
                  <DetailLine label={t('recoveryBootstrapTab.restoreType')} value={restoreTypeLabel(selectedToken.restoreType)} />
                  <DetailLine label={t('recoveryBootstrapTab.snapshot')} value={selectedToken.snapshotId && snapshotLabelById.has(selectedToken.snapshotId)
                    ? (
                      <HashLink data-testid="recovery-token-snapshot-link" hash={buildSnapshotHash(selectedToken.snapshotId)} className="break-all text-xs font-medium text-primary hover:underline">
                        {selectedTokenSnapshotLabel ?? selectedToken.snapshotId}
                      </HashLink>
                    )
                    : <span className="break-all font-mono text-xs">{selectedToken.snapshotId ?? '-'}</span>} />
                  <DetailLine label={t('recoveryBootstrapTab.detail.device')} value={selectedToken.deviceId && selectedToken.deviceName
                    ? <DeviceNameLink id={selectedToken.deviceId} name={selectedToken.deviceName} className="text-xs" />
                    : <span className="break-all font-mono text-xs">{selectedToken.deviceName ?? selectedToken.deviceId ?? '-'}</span>} />
                  <DetailLine label={t('recoveryBootstrapTab.expires')} value={selectedToken.expiresAt ? formatTime(selectedToken.expiresAt) : '-'} />
                  <DetailLine label={t('recoveryBootstrapTab.detail.authenticated')} value={selectedToken.authenticatedAt ? formatTime(selectedToken.authenticatedAt) : '-'} />
                  <DetailLine label={t('recordStatus.completed')} value={selectedToken.completedAt ? formatTime(selectedToken.completedAt) : '-'} />
                  <DetailLine label={t('recoveryBootstrapTab.used')} value={selectedToken.usedAt ? formatTime(selectedToken.usedAt) : '-'} />
                </div>

                <div className="rounded-lg border bg-muted/20 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-semibold text-foreground">{t('recoveryBootstrapTab.exactCliCommand')}</p>
                      <p className="text-xs text-muted-foreground">
                        {t('recoveryBootstrapTab.exactWhenThePlaintextTokenIsKnownIn')} </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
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
                          className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-60"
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
                        className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-60"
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
                                {bundleStatusLabel(artifact.status)}
                                {artifact.completedAt ? ` • ${formatTime(artifact.completedAt)}` : ''}
                              </p>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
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
                                  ? t('recoveryBootstrapTab.bundleStatus.unsigned')
                                  : artifact.signatureFormat
                                    ? t('recoveryBootstrapTab.signedWith', { format: artifact.signatureFormat, key: artifact.signingKeyId ?? t('recoveryBootstrapTab.unknownKey') })
                                    : t('recordStatus.pending')}
                              </p>
                              {artifact.signedAt ? <p>{t('recoveryBootstrapTab.signedAt')} {formatTime(artifact.signedAt)}</p> : null}
                            </div>
                          ) : null}
                          <TrustMetadata metadata={artifact.metadata} />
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
                      <span className="font-semibold">{t('recoveryBootstrapTab.failureReason')} </span>
                      {restoreFailureReason(selectedToken.restoreResult)}
                    </p>
                  ) : null}
                  <RestoreResultNotices result={selectedToken.restoreResult} />
                  {selectedToken.restoreJobId || selectedToken.restoreResult || selectedToken.linkedRestoreJob?.status ? (
                    <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                      <DetailLine label={t('recoveryBootstrapTab.detail.restoreJobId')} value={selectedToken.restoreJobId ?? '-'} />
                      <DetailLine label={t('recoveryBootstrapTab.detail.restoreStatus')} value={selectedToken.linkedRestoreJob?.status ? restoreStatusLabel(selectedToken.linkedRestoreJob.status) : '-'} />
                      <DetailLine label={t('recoveryBootstrapTab.detail.restoredFiles')} value={selectedToken.linkedRestoreJob?.restoredFiles ?? '-'} />
                      <DetailLine
                        label={t('recoveryBootstrapTab.detail.restoredSize')}
                        value={
                          typeof selectedToken.linkedRestoreJob?.restoredSize === 'number'
                            ? formatBytes(selectedToken.linkedRestoreJob.restoredSize)
                            : '-'
                        }
                      />
                      <DetailLine label={t('recordStatus.completed')} value={selectedToken.linkedRestoreJob?.completedAt ? formatTime(selectedToken.linkedRestoreJob.completedAt) : '-'} />
                      <DetailLine label={t('recoveryBootstrapTab.detail.restoreResult')} value={<pre className="whitespace-pre-wrap wrap-break-word text-xs text-foreground">{renderJson(selectedToken.restoreResult)}</pre>} />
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
                        {copyStatusId === `${selectedToken.id}-bootstrap` ? t('recoveryBootstrapTab.copied') : t('recoveryBootstrapTab.copyBundleJson')}
                      </button>
                    </div>

                    <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                      <DetailLine label={t('recoveryBootstrapTab.detail.providerType')} value={selectedBootstrap.providerType ?? '-'} />
                      <DetailLine label={t('recoveryBootstrapTab.detail.targetConfig')} value={<pre className="whitespace-pre-wrap wrap-break-word text-xs">{renderJson(selectedBootstrap.targetConfig)}</pre>} />
                      <DetailLine label={t('recoveryBootstrapTab.detail.backupConfig')} value={selectedBootstrap.backupConfig?.name ?? selectedBootstrap.backupConfig?.id ?? '-'} />
                      <DetailLine label={t('recoveryBootstrapTab.detail.snapshotLabel')} value={selectedBootstrap.snapshot?.label ?? selectedBootstrap.snapshot?.id ?? '-'} />
                      <DetailLine label={t('recoveryBootstrapTab.detail.snapshotTime')} value={selectedBootstrap.snapshot?.timestamp ? formatTime(selectedBootstrap.snapshot.timestamp) : '-'} />
                      <DetailLine label={t('recoveryBootstrapTab.detail.downloadMode')} value={selectedBootstrap.download?.type ?? '-'} />
                      <DetailLine label={t('recoveryBootstrapTab.detail.downloadScope')} value={selectedBootstrap.download?.pathPrefix ?? '-'} />
                      <DetailLine label={t('recoveryBootstrapTab.detail.accessExpires')} value={selectedBootstrap.download?.expiresAt ? formatTime(selectedBootstrap.download.expiresAt) : t('recoveryBootstrapTab.detail.signInAgain')} />
                    </div>
                  </div>
                )}
              </div>
            ) : linkedToken.state === 'failed' ? (
              <div className="mt-4">
                <ErrorState testId="recovery-linked-token-error" title={t('recoveryBootstrapTab.failedToLoadToken')} onRetry={linkedToken.retry} />
              </div>
            ) : linkedToken.state !== null ? (
              <LoadingState layout="block" testId="recovery-linked-token-loading" />
            ) : (
              <div className="mt-4 rounded-md border border-dashed bg-muted/20 p-4 text-sm text-muted-foreground">
                {t('recoveryBootstrapTab.createOrLoadARecoveryTokenToInspect')} </div>
            )}
          </div>
        </div>
      </div>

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
