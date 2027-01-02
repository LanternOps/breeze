// Bare-metal recovery W04a: create a recovery code for a whole-machine
// snapshot and watch its status advance live. See spec
// docs/superpowers/specs/backup/2026-09-10-bare-metal-boot-media-recovery-design.md
// Sec8.1 and plan docs/superpowers/plans/backup/2026-09-10-bare-metal-w04a-recovery-codes-state-machine-checkin.md
// Task 7.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, XCircle } from 'lucide-react';
import { isIncomplete, recoveryOptionLabel } from './snapshotCoverage';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, handleActionError, ActionError } from '../../lib/runAction';
import {
  isUnattestedRestoreStepUp,
  suppressUnattestedRestoreStepUpToast,
  useUnattestedRestoreStepUp,
  type UnattestedRestoreExtras,
} from './useUnattestedRestoreStepUp';
import { suppressSecondFactorStepUpToast, useSecondFactorStepUp } from '../shared/useSecondFactorStepUp';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import { formatTime } from '@/lib/dateTimeFormat';
import HashLink from '../shared/HashLink';
import { buildSnapshotHash } from './snapshotAddress';
import { EntityLink } from '../shared/EntityLink';
import { TERMINAL_STATUSES, UnusedRecoveryCode, formatRecoveryTime, unusedCode, wasCancelled, type RecoveryCodeFacts } from './UnusedRecoveryCode';

type RecoveryIdentity = 'original' | 'new';

type RecoveryStatus =
  | 'created'
  | 'media_booted'
  | 'planned'
  | 'restoring'
  | 'validated'
  | 'rebooted'
  | 'checked_in'
  | 'completed'
  | 'failed'
  | 'refused';

const TIMELINE_STATUSES: RecoveryStatus[] = [
  'created', 'media_booted', 'planned', 'restoring', 'validated', 'rebooted', 'checked_in',
];

interface RecoverySnapshotOption {
  coverageKind: string | null;
  id: string;
  deviceId: string | null;
  label: string | null;
  deviceName: string | null;
  timestamp: string | null;
}

interface RecoverySummary {
  id: string;
  deviceId: string;
  snapshotId: string | null;
  identity: RecoveryIdentity;
  status: RecoveryStatus;
  overdue: boolean;
  codeExpiresAt: string;
  codeOpen: boolean;
  startedBy: RecoveryCodeFacts['startedBy'];
  failureReason: string | null;
  fileIndexStatus: 'none' | 'agent' | 'hydrating' | 'complete' | 'failed' | null;
}

interface CreatedRecovery extends RecoverySummary {
  code: string;
  /** When it runs out, in the time of this browser; null when that cannot be told. */
  endsAt: number | null;
}

/**
 * The end of a code that just arrived, counted from now: the clock of the browser may be
 * ahead or behind, and a code that is taken away too early can never be shown again.
 */
function endOfNewCode(expires: string, created: string | null): number | null {
  const end = Date.parse(expires);
  const life = created ? end - Date.parse(created) : NaN;
  if (life > 0) return Date.now() + life;
  return end > Date.now() ? end : null;
}

const POLL_INTERVAL_MS = 10_000;


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function toText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseSnapshotOptions(payload: unknown): RecoverySnapshotOption[] {
  const list = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
  const out: RecoverySnapshotOption[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    out.push({
      id: item.id,
      coverageKind: toText(item.coverageKind),
      deviceId: toText(item.deviceId),
      label: toText(item.label),
      deviceName: toText(item.deviceName) ?? toText(item.deviceHostname),
      timestamp: toText(item.createdAt) ?? toText(item.timestamp),
    });
  }
  return out;
}

function parseRecoverySummary(payload: unknown): RecoverySummary | null {
  if (!isRecord(payload) || typeof payload.id !== 'string') return null;
  return {
    id: payload.id,
    deviceId: typeof payload.deviceId === 'string' ? payload.deviceId : '',
    snapshotId: toText(payload.snapshotId),
    identity: payload.identity === 'new' ? 'new' : 'original',
    status: (typeof payload.status === 'string' ? payload.status : 'created') as RecoveryStatus,
    overdue: payload.overdue === true,
    codeExpiresAt: toText(payload.codeExpiresAt) ?? '',
    codeOpen: !['codeUsedAt', 'recoveryTokenId', 'executingDeviceId', 'drExecutionId'].some((key) => payload[key]),
    startedBy: payload.drExecutionId ? 'plan' : payload.executingDeviceId ? 'host' : null,
    failureReason: toText(payload.failureReason),
    fileIndexStatus:
      typeof payload.fileIndexStatus === 'string'
        ? (payload.fileIndexStatus as RecoverySummary['fileIndexStatus'])
        : null,
  };
}

function parseRecoveryList(payload: unknown): RecoverySummary[] {
  const list = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
  const out: RecoverySummary[] = [];
  for (const item of list) {
    const parsed = parseRecoverySummary(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

export interface BareMetalRecoveryPanelProps {
  orgId?: string;
}

export default function BareMetalRecoveryPanel({ orgId }: BareMetalRecoveryPanelProps) {
  const { t } = useTranslation('backup');
  const { permissions, can } = usePermissions();
  // Unknown permissions (still loading) refuse nothing: the server's answer decides.
  const mayCreate = !permissions || (can('backup', 'write') && can('devices', 'execute'));
  const [snapshots, setSnapshots] = useState<RecoverySnapshotOption[]>([]);
  const [snapshotsState, setSnapshotsState] = useState<'loading' | 'loaded' | 'error'>('loading');
  const [selectedSnapshotId, setSelectedSnapshotId] = useState('');
  const [identity, setIdentity] = useState<RecoveryIdentity>('original');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createErrorReasons, setCreateErrorReasons] = useState<string[]>([]);
  const [created, setCreated] = useState<CreatedRecovery | null>(null);
  const [active, setActive] = useState<RecoverySummary | null>(null);
  const snapshotSelect = useRef<HTMLSelectElement | null>(null);
  const closeCodeButton = useRef<HTMLButtonElement | null>(null);
  const [, lookAgain] = useState(0);
  // Set when a code was closed: the form that takes its place gets the focus the closed button had.
  const focusForm = useRef(false);

  const orgQuery = useMemo(() => (orgId ? `orgId=${encodeURIComponent(orgId)}&` : ''), [orgId]);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  // Counts the loads and the created recoveries: a list read before the latest of them picks no recovery to follow.
  const followed = useRef(0);

  const onUnauthorized = useCallback(() => {
    navigateTo(loginPathWithNext());
  }, []);

  const loadInitialData = useCallback(async () => {
    const load = ++followed.current;
    setSnapshotsState('loading');
    try {
      const [snapshotsRes, recoveriesRes] = await Promise.all([
        fetchWithAuth(`/backup/snapshots?${orgQuery}bareMetalRestorable=true`),
        fetchWithAuth(`/backup/bmr/recoveries?${orgQuery}limit=20`),
      ]);
      const snapshotsBody = snapshotsRes.ok ? await snapshotsRes.json().catch(() => null) : null;
      if (snapshotsRes.ok && isRecord(snapshotsBody)) {
        setSnapshots(parseSnapshotOptions(snapshotsBody));
        setSnapshotsState('loaded');
      } else {
        setSnapshotsState('error');
      }
      if (recoveriesRes.ok) {
        const recoveries = parseRecoveryList(await recoveriesRes.json().catch(() => null));
        // The list is ordered most-recent-first: show the last recovery
        // regardless of status — a terminal one still needs to render (its
        // failure reason, or just settle the timeline) even though the
        // polling effect below will never start a timer for it.
        const mostRecent = recoveries[0];
        if (mostRecent && load === followed.current) setActive(mostRecent);
      }
    } catch (err) {
      // Best-effort background load — the create form still renders, but the
      // user is told the snapshot list did not load rather than being left
      // with an unexplained empty select.
      console.error('[BareMetalRecoveryPanel] initial load failed', err);
      setSnapshotsState('error');
    }
  }, [orgQuery]);

  useEffect(() => {
    void loadInitialData();
  }, [loadInitialData]);

  const stopPolling = useCallback(() => {
    if (pollTimer.current) {
      clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
  }, []);

  const readRecovery = useCallback(async (id: string): Promise<RecoverySummary | null> => {
    try {
      const res = await fetchWithAuth(`/backup/bmr/recoveries/${id}?${orgQuery.slice(0, -1)}`);
      return res.ok ? parseRecoverySummary(await res.json().catch(() => null)) : null;
    } catch {
      return null;
    }
  }, [orgQuery]);

  const activeId = active?.id;
  const activeStatus = active?.status;

  useEffect(() => {
    if (!activeId || (activeStatus && TERMINAL_STATUSES.has(activeStatus))) {
      stopPolling();
      return;
    }
    stopPolling();
    // False once another recovery is followed: a late answer of this one is not taken then.
    let current = true;
    pollTimer.current = setInterval(() => {
      // A code runs out also while no answer comes.
      lookAgain((n) => n + 1);
      void (async () => {
        // A transient poll failure just leaves the current status showing
        // until the next tick — no need to surface a toast for this.
        const summary = await readRecovery(activeId);
        if (summary && current) setActive(summary);
      })();
    }, POLL_INTERVAL_MS);
    return () => {
      current = false;
      stopPolling();
    };
  }, [activeId, activeStatus, readRecovery, stopPolling]);

  useEffect(() => stopPolling, [stopPolling]);

  // "… has not ended, it is shown below" is over when that recovery has.
  const blockedBelow = t('bareMetalRecovery.unused.blockedBelow');
  useEffect(() => {
    if (createError === blockedBelow && activeStatus && TERMINAL_STATUSES.has(activeStatus)) setCreateError(null);
  }, [activeStatus, blockedBelow, createError]);

  // A backup without an integrity attestation is recovered only after the
  // operator confirms it (two-factor when enabled); the server asks for it.
  const unattestedStepUp = useUnattestedRestoreStepUp();
  // The recovery code is a credential: the server may first ask for a second
  // factor, confirmed once even when the integrity confirmation follows.
  const secondFactor = useSecondFactorStepUp();
  const { run: runWithSecondFactor } = secondFactor;

  const submitCreate = useCallback(async (extras: UnattestedRestoreExtras): Promise<boolean> => {
    setCreateError(null);
    setCreateErrorReasons([]);
    if (!selectedSnapshotId || !snapshots.some((s) => s.id === selectedSnapshotId && !isIncomplete(s))) {
      setCreateError(t('bareMetalRecovery.selectSnapshotFirst'));
      return false;
    }
    setCreating(true);
    try {
      const outcome = await runWithSecondFactor((secondFactorGrant) => runAction<CreatedRecovery>({
        request: () =>
          fetchWithAuth(`/backup/bmr/recoveries?${orgQuery.slice(0, -1)}`, {
            method: 'POST',
            body: JSON.stringify({ snapshotId: selectedSnapshotId, identity, ...extras, ...(secondFactorGrant ? { secondFactorGrant } : {}) }),
          }),
        errorFallback: t('bareMetalRecovery.createFailed'),
        friendly: (code) => (code === 'recovery_in_progress' ? t('bareMetalRecovery.unused.blocked') : undefined),
        suppressErrorToast: (status, code) =>
          suppressUnattestedRestoreStepUpToast(status, code) || suppressSecondFactorStepUpToast(status, code),
        parseSuccess: (data) => {
          const summary = parseRecoverySummary(data);
          const code = isRecord(data) && typeof data.code === 'string' ? data.code : null;
          if (!summary || !code) throw new Error('malformed create response');
          return { ...summary, code, endsAt: endOfNewCode(summary.codeExpiresAt, isRecord(data) ? toText(data.createdAt) : null) };
        },
        onUnauthorized,
      }));
      if (!outcome.confirmed) return false;
      const result = outcome.value;
      followed.current += 1;
      setCreated(result);
      // The code stays in `created` alone, so that closing it leaves no copy.
      const { code: _code, endsAt: _endsAt, ...followedRecovery } = result;
      setActive(followedRecovery);
      return true;
    } catch (err) {
      // The confirmation prompt handles a step-up request.
      if (isUnattestedRestoreStepUp(err)) throw err;
      if (err instanceof ActionError) {
        const body = err.body;
        if (isRecord(body) && Array.isArray(body.reasons)) {
          setCreateErrorReasons(body.reasons.filter((r): r is string => typeof r === 'string'));
        }
        setCreateError(err.message);
        if (isRecord(body) && body.error === 'recovery_in_progress') {
          // The one that blocks takes the place of the last one below: it says what it waits for.
          const follow = ++followed.current;
          // Without an id the one in the way ended before the server could name it.
          if (typeof body.recoveryId !== 'string') {
            setCreateError(t('bareMetalRecovery.unused.blockedEnded'));
            return false;
          }
          const blocking = await readRecovery(body.recoveryId);
          if (follow !== followed.current) return false;
          if (blocking) setActive(blocking);
          setCreateError(blocking ? blockedBelow : t('bareMetalRecovery.unused.blockedNotRead'));
        }
      } else {
        handleActionError(err, t('bareMetalRecovery.createFailed'));
        setCreateError(t('bareMetalRecovery.createFailed'));
      }
      return false;
    } finally {
      setCreating(false);
    }
  }, [snapshots, selectedSnapshotId, identity, orgQuery, t, blockedBelow, onUnauthorized, readRecovery, runWithSecondFactor]);

  // The code goes for good: nothing here keeps it. The status of its recovery stays in view.
  const closeCode = () => {
    focusForm.current = true;
    setCreated(null);
    setSelectedSnapshotId('');
    setIdentity('original');
    setCreateError(null);
    setCreateErrorReasons([]);
  };
  // A code that ran out goes too, before it is drawn again; what was chosen in the form stays.
  const ranOut = created !== null && created.endsAt !== null && created.endsAt <= Date.now()
    && active?.id === created.id && unusedCode(active) !== null;
  useLayoutEffect(() => {
    if (!ranOut) return;
    focusForm.current = closeCodeButton.current !== null && document.activeElement === closeCodeButton.current;
    setCreated(null);
  }, [ranOut]);
  useEffect(() => {
    if (created || !focusForm.current) return;
    focusForm.current = false;
    snapshotSelect.current?.focus();
  }, [created, active]);

  const takeUnusedState = (recovery: RecoverySummary) => {
    setActive((current) => (current?.id === recovery.id ? recovery : current));
    if (!wasCancelled(recovery)) return;
    // The button that was pressed goes, and so does what stood in the way of the form.
    focusForm.current = true;
    setCreated((current) => (current?.id === recovery.id ? null : current));
    setCreateError(null);
  };

  const { run: runWithStepUp } = unattestedStepUp;
  const handleCreate = useCallback(
    // Every other failure was surfaced by submitCreate itself.
    () => runWithStepUp(submitCreate).catch(() => undefined),
    [runWithStepUp, submitCreate],
  );

  // `completed` (identity: 'new' recoveries validated straight through,
  // never going via rebooted/checked_in — see canTransition on the server)
  // has no slot of its own in TIMELINE_STATUSES: treat it as "every step
  // reached" rather than falling through to timelineIndex -1 (nothing lit).
  const timelineIndex =
    active?.status === 'completed'
      ? TIMELINE_STATUSES.length - 1
      : active
        ? TIMELINE_STATUSES.indexOf(active.status)
        : -1;
  // The name of a device as the list of snapshots gives it; a recovery carries only the id.
  const deviceLabel = (deviceId: string | null, name?: string | null): string => {
    const known = name ?? (deviceId ? snapshots.find((s) => s.deviceId === deviceId && s.deviceName)?.deviceName : null);
    if (known) return known;
    return deviceId
      ? t('bareMetalRecovery.subject.unnamedDevice', { id: deviceId.slice(0, 8) })
      : t('bareMetalRecovery.subject.deviceUnknown');
  };
  const snapshotTime = ({ snapshotId }: RecoverySummary): string => {
    if (!snapshotId) return t('bareMetalRecovery.subject.noSnapshot');
    const snapshot = snapshots.find((s) => s.id === snapshotId);
    if (snapshot) return snapshot.timestamp ? formatRecoveryTime(snapshot.timestamp) : t('bareMetalRecovery.subject.timeUnknown');
    if (snapshotsState === 'loading') return t('common:stateParts.loading');
    return snapshotsState === 'error'
      ? t('bareMetalRecovery.subject.listUnread')
      : t('bareMetalRecovery.subject.notListed', { id: snapshotId.slice(0, 8) });
  };
  const isFailedOrRefused = active?.status === 'failed' || active?.status === 'refused';

  return (
    <div className="space-y-4 rounded-lg border p-4" data-testid="bare-metal-recovery-panel">
      <div>
        <h3 className="text-sm font-semibold">
          {t('bareMetalRecovery.title')}
        </h3>
        <p className="text-xs text-muted-foreground">{t('bareMetalRecovery.description')}</p>
      </div>

      {!created && (
        <div className="space-y-3">
          <div>
            <label className="mb-1 block text-xs font-medium" htmlFor="bare-metal-recovery-snapshot">
              {t('bareMetalRecovery.snapshotLabel')}
            </label>
            <select
              id="bare-metal-recovery-snapshot"
              ref={snapshotSelect}
              className="w-full rounded border px-2 py-1 text-sm"
              value={selectedSnapshotId}
              onChange={(e) => setSelectedSnapshotId(e.target.value)}
            >
              <option value="">{t('bareMetalRecovery.selectSnapshotPlaceholder')}</option>
              {snapshots.map((s) => (
                <option key={s.id} value={s.id} disabled={isIncomplete(s)}
                  data-testid={isIncomplete(s) ? 'bare-metal-incomplete-backup' : undefined}>
                  {recoveryOptionLabel(
                    t,
                    s,
                    [deviceLabel(s.deviceId, s.deviceName), s.label ?? s.id, s.timestamp && formatRecoveryTime(s.timestamp)]
                      .filter(Boolean)
                      .join(' — '),
                  )}
                </option>
              ))}
            </select>
            {snapshotsState === 'error' && (
              <p className="mt-1 text-xs text-destructive" role="alert" data-testid="bare-metal-recovery-load-error">
                {t('bareMetalRecovery.snapshotsLoadFailed')}
              </p>
            )}
            {snapshotsState === 'loaded' && snapshots.length === 0 && (
              <p className="mt-1 text-xs text-muted-foreground" data-testid="bare-metal-recovery-no-snapshots">
                {t('bareMetalRecovery.noSnapshots')}
              </p>
            )}
          </div>

          <fieldset className="space-y-1">
            <legend className="mb-1 text-xs font-medium">{t('bareMetalRecovery.identityLabel')}</legend>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="bare-metal-recovery-identity"
                checked={identity === 'original'}
                onChange={() => setIdentity('original')}
              />
              {t('bareMetalRecovery.identityOriginal')}
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="bare-metal-recovery-identity"
                checked={identity === 'new'}
                onChange={() => setIdentity('new')}
              />
              {t('bareMetalRecovery.identityNew')}
            </label>
          </fieldset>

          {secondFactor.prompt}
          {unattestedStepUp.prompt}
          {createError && (
            <div className="text-sm text-destructive" data-testid="bare-metal-recovery-create-error">
              <p>{createError}</p>
              {createErrorReasons.length > 0 && (
                <ul className="list-inside list-disc">
                  {createErrorReasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <button
            type="button"
            className="rounded bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
            disabled={creating || !mayCreate}
            aria-describedby={mayCreate ? undefined : 'bare-metal-recovery-blocked'}
            onClick={() => void handleCreate()}
          >
            {creating ? <Loader2 className="mr-1 inline h-4 w-4 animate-spin" /> : null}
            {t('bareMetalRecovery.createButton')}
          </button>
          {!mayCreate && (
            <p id="bare-metal-recovery-blocked" className="text-xs text-muted-foreground">{t('bareMetalRecovery.createNotAllowed')}</p>
          )}
        </div>
      )}

      {created && (
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">{t('bareMetalRecovery.codeInstructions')}</p>
          <div
            className="rounded border bg-muted px-4 py-3 text-center font-mono text-2xl tracking-widest"
            data-testid="bare-metal-recovery-code"
          >
            {created.code}
          </div>
          <p className="text-xs text-muted-foreground">
            {t('bareMetalRecovery.codeExpires', {
              time: formatTime(created.codeExpiresAt, { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
            })}
          </p>
          <p className="text-xs text-muted-foreground" data-testid="bare-metal-recovery-code-once">
            {t('bareMetalRecovery.codeShownOnce')}
          </p>
          <button
            ref={closeCodeButton}
            type="button"
            className="mt-2 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
            data-testid="bare-metal-recovery-next"
            onClick={closeCode}
          >
            {t('bareMetalRecovery.closeAndCreateAnother')}
          </button>
        </div>
      )}

      {active && (
        <div className="space-y-2" data-testid="bare-metal-recovery-status">
          <div className="text-sm" data-testid="bare-metal-recovery-subject">
            <p className="font-medium">{t('bareMetalRecovery.subject.title')}</p>
            <p className="flex flex-wrap items-center gap-x-1 text-muted-foreground">
              {t('bareMetalRecovery.subject.device')}:{' '}
              {active.deviceId
                ? <EntityLink kind="device" id={active.deviceId} name={deviceLabel(active.deviceId)} />
                : t('bareMetalRecovery.subject.deviceUnknown')}
            </p>
            <p className="text-muted-foreground">
              {t('bareMetalRecovery.subject.snapshot')}:{' '}
              {active.snapshotId && snapshots.some((s) => s.id === active.snapshotId) && can('backup', 'read')
                ? <HashLink hash={buildSnapshotHash(active.snapshotId)} className="text-primary hover:underline">{snapshotTime(active)}</HashLink>
                : snapshotTime(active)}
            </p>
          </div>

          {active.overdue && (
            <div
              className="flex items-center gap-2 rounded border border-warning/40 bg-warning/15 px-3 py-2 text-sm text-warning-ink"
              data-testid="bare-metal-recovery-overdue-notice"
            >
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{t('bareMetalRecovery.overdueNotice')}</span>
            </div>
          )}

          <UnusedRecoveryCode
            key={active.id}
            recovery={active}
            device={active.deviceId ? deviceLabel(active.deviceId) : t('bareMetalRecovery.subject.deviceUnknown')}
            snapshotTaken={snapshotTime(active)}
            orgQuery={orgQuery.slice(0, -1)}
            read={readRecovery}
            parse={parseRecoverySummary}
            onRead={takeUnusedState}
            onUnauthorized={onUnauthorized}
          />

          {active.fileIndexStatus && active.fileIndexStatus !== 'complete' && !isFailedOrRefused && (
            <div
              className="flex items-center gap-2 rounded border border-muted bg-muted/40 px-3 py-2 text-sm text-muted-foreground"
              data-testid="bare-metal-recovery-file-index-status"
            >
              {active.fileIndexStatus === 'hydrating' ? (
                <>
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                  <span>{t('bareMetalRecovery.fileIndexPreparing')}</span>
                </>
              ) : active.fileIndexStatus === 'failed' ? (
                <>
                  <AlertTriangle className="h-4 w-4 shrink-0 text-warning" />
                  <span>{t('bareMetalRecovery.fileIndexFailed')}</span>
                </>
              ) : (
                <span>{t('bareMetalRecovery.fileIndexNotMade')}</span>
              )}
            </div>
          )}

          {wasCancelled(active) ? (
            <p className="rounded border bg-muted/40 px-3 py-2 text-sm font-medium" data-testid="bare-metal-recovery-cancelled">
              {t('bareMetalRecovery.unused.cancelled')}
            </p>
          ) : isFailedOrRefused ? (
            <div
              className="flex items-start gap-2 rounded border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm"
              data-testid="bare-metal-recovery-failure"
            >
              <XCircle className="h-4 w-4 shrink-0 text-destructive" />
              <div>
                <p className="font-medium">
                  {active.status === 'failed' ? t('bareMetalRecovery.statusFailed') : t('bareMetalRecovery.statusRefused')}
                </p>
                {active.failureReason && <p className="text-muted-foreground">{active.failureReason}</p>}
              </div>
            </div>
          ) : (
            <ol className="flex flex-wrap gap-2 text-xs">
              {TIMELINE_STATUSES.map((status, idx) => {
                const reached = timelineIndex >= 0 && idx <= timelineIndex;
                return (
                  <li
                    key={status}
                    data-testid={`bare-metal-recovery-timeline-${status}`}
                    className={cn(
                      'flex items-center gap-1 rounded-full border px-2 py-0.5',
                      reached ? 'border-primary text-primary' : 'border-muted-foreground/30 text-muted-foreground',
                    )}
                  >
                    {reached && <CheckCircle2 className="h-3 w-3" />}
                    {/* A new-identity recovery ends at `completed` and never checks in. */}
                    {status === 'checked_in' && active?.status === 'completed'
                      ? t('bareMetalRecovery.status.completed')
                      : t(/* i18n-dynamic */ `bareMetalRecovery.status.${status}`)}
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      )}
    </div>
  );
}
