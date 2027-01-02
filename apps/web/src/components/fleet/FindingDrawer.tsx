import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Loader2, Wrench, XCircle } from 'lucide-react';
import { cn, formatRelativeTime } from '@/lib/utils';
import { formatNumber } from '@/lib/i18n/format';
import { usePermissions } from '@/lib/permissions';
import { handleActionError } from '@/lib/runAction';
import { getFinding, patchFinding } from '@/services/fleetFindings';
import type {
  FleetFinding, FleetFindingDetail, FleetFindingLifecycleAction,
} from '@/services/fleetFindings';
import {
  RESOLUTION_REASON_LABEL_KEYS,
  RUN_STATUS_CHIP_CLASSES, RUN_STATUS_LABEL_KEYS, STATUS_CHIP_CLASSES, STATUS_LABEL_KEYS,
} from './findingLabels';
import { fixWords } from './fixWords';
import { useStableT } from '@/lib/i18n/useStableT';
import { FindingEvidence } from './FindingEvidence';
import { FindingMembersList } from './FindingMembersList';
import { findingIdFromHash } from './findingFilterQuery';
import { clearFindingMembersHash } from './findingMembers';
import ReadFailed from '../shared/ReadFailed';
import { Drawer } from '../shared/Drawer';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { EntityLink } from '../shared/EntityLink';

/** Spelled out in full: Tailwind only generates classes it finds literally. */
const MEMBERS_SECTION =
  'sm:[&_[data-testid=finding-members-list-bulk]]:sticky sm:[&_[data-testid=finding-members-list-bulk]]:top-0 sm:[&_[data-testid=finding-members-list-bulk]]:z-10';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** An empty object or array carries nothing to show; skip the section rather
 *  than print raw braces. */
function hasEvidence(evidence: unknown): boolean {
  if (evidence == null) return false;
  if (Array.isArray(evidence)) return evidence.length > 0;
  if (typeof evidence === 'object') return Object.keys(evidence).length > 0;
  return true;
}

interface FindingDrawerProps {
  findingId: string;
  onClose: () => void;
  /** Lets the feed keep its row in sync after a lifecycle transition. */
  onStatusChange?: (finding: FleetFinding) => void;
  /** Task 10 supplies the remediation action picker; default is a no-op. */
  onRemediate?: (finding: FleetFindingDetail) => void;
  /** Called with each loaded detail, so the feed learns which organization the
   *  open finding belongs to (a hash deep link carries only its id). */
  onLoaded?: (finding: FleetFindingDetail) => void;
  /** Opens one of the finding's runs: what happened on each device. */
  onOpenRun?: (runId: string) => void;
  /** Counts up when a run may have changed: the history is then read again, nothing else. */
  runsRevision?: number;
}

export default function FindingDrawer({
  findingId, onClose, onStatusChange, onRemediate, onLoaded, onOpenRun, runsRevision = 0,
}: FindingDrawerProps) {
  const { t } = useTranslation('common');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  // The details with the id they were read for: another finding's details (and
  // its members list) never show under this id while this one loads, and the
  // lifecycle buttons act on `findingId`.
  const [loaded, setLoaded] = useState<{ forId: string; detail: FleetFindingDetail } | null>(null);
  const finding = loaded?.forId === findingId ? loaded.detail : null;
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<FleetFindingLifecycleAction | null>(null);
  const [showDismiss, setShowDismiss] = useState(false);
  const [dismissNotes, setDismissNotes] = useState('');
  const mounted = useRef(true);
  // Latest callback without making it a load dependency: a parent passing an
  // inline function must not refetch the finding on every render.
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setError(null);
    setShowDismiss(false);
    setDismissNotes('');

    getFinding(findingId)
      .then((detail) => {
        if (cancelled) return;
        setLoaded({ forId: findingId, detail });
        onLoadedRef.current?.(detail);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoaded(null);
        setError(
          err instanceof Error && err.message
            ? err.message
            : stableT('longTail.fleet.FindingDrawer.errors.loadFailed')
        );
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => { cancelled = true; };
  }, [findingId, stableT]);

  // Only the history: a note being typed and the list of devices stay.
  const [runsRetry, setRunsRetry] = useState(0);
  const [runsFailedFor, setRunsFailedFor] = useState<string | null>(null);
  const [runsReading, setRunsReading] = useState(false);
  const runsRead = `${runsRevision}.${runsRetry}`;
  const shownRunsRead = useRef(runsRead);
  useEffect(() => {
    if (shownRunsRead.current === runsRead) return;
    shownRunsRead.current = runsRead;
    let cancelled = false;
    setRunsReading(true);
    getFinding(findingId).then(
      ({ runs }) => {
        if (cancelled) return;
        setRunsReading(false);
        setRunsFailedFor(null);
        setLoaded((prev) => (prev?.forId === findingId ? { ...prev, detail: { ...prev.detail, runs } } : prev));
      },
      // The history as it was read before stays, and says that it is not the latest.
      () => {
        if (cancelled) return;
        setRunsReading(false);
        setRunsFailedFor(findingId);
      },
    );
    // A read that is given up ends here: its answer no longer does it.
    return () => { cancelled = true; setRunsReading(false); };
  }, [findingId, runsRead]);

  // Another finding is another list: its members start on page one with the
  // default order, whatever the previous finding's list left in the URL.
  const shownFindingId = useRef(findingId);
  useIsomorphicLayoutEffect(() => {
    if (shownFindingId.current === findingId) return;
    shownFindingId.current = findingId;
    clearFindingMembersHash();
  }, [findingId]);

  const runLifecycle = useCallback(
    async (action: FleetFindingLifecycleAction, notes?: string) => {
      setPendingAction(action);
      try {
        // Call with two args when there are no notes — an explicit trailing
        // `undefined` would otherwise ride along into the request builder.
        const updated = notes === undefined
          ? await patchFinding(findingId, action)
          : await patchFinding(findingId, action, notes);
        // The list hears of it also when this drawer was closed meanwhile.
        onStatusChange?.(updated);
        if (!mounted.current) return;
        // Merge onto the loaded detail so members/runs survive the transition;
        // never onto another finding's, opened while the request ran.
        setLoaded((prev) =>
          prev && prev.forId === findingId ? { forId: findingId, detail: { ...prev.detail, ...updated } } : prev
        );
        if (action === 'dismiss') {
          setShowDismiss(false);
          setDismissNotes('');
        }
      } catch (err) {
        // runAction already toasted anything but a 401 / non-ActionError; this
        // keeps the failure from being swallowed and leaves the finding in its
        // pre-mutation state (no optimistic lie).
        handleActionError(err, t('longTail.fleet.FindingDrawer.errors.lifecycleFailed'));
      } finally {
        if (mounted.current) setPendingAction(null);
      }
    },
    [findingId, onStatusChange, t]
  );

  const { can } = usePermissions();
  // What the routes ask for: a change of the finding is a write, a fix runs on its devices.
  const mayChange = can('devices', 'write');
  const status = finding?.status;
  const canAcknowledge = mayChange && status === 'open';
  const canDismiss = mayChange && (status === 'open' || status === 'acknowledged');
  const canReopen = mayChange && (status === 'acknowledged' || status === 'dismissed');
  // A closed finding (resolved or dismissed) can no longer be remediated —
  // its device membership may be stale, and dismissal was a deliberate call
  // not to act. Reopening (see canReopen) is the only way back to actionable.
  const canRemediate = can('devices', 'execute') && (status === 'open' || status === 'acknowledged');
  const offersAnything = canRemediate || canAcknowledge || canDismiss || canReopen;
  const hasRemediationTargets = (finding?.deviceCount ?? 0) > 0;
  const busy = pendingAction !== null;
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: canDismiss && dismissNotes.trim() !== '',
    busy,
    onClose,
    // It stays under a run that opens over it, with the note.
    closesOnHash: (next, current) => findingIdFromHash(next) !== findingIdFromHash(current),
  });

  return (
    <>
    <Drawer
      open
      onClose={requestClose}
      closeDisabled={busy}
      width="max-w-4xl"
      dataTestId="finding-drawer"
      // The run-progress panel opens over this drawer, and takes the focus one
      // frame later: Escape is that panel's first, then this drawer's.
      yieldEscapeToModalsAbove
      title={<span className="block truncate">{finding?.title ?? t('longTail.fleet.FindingDrawer.heading')}</span>}
    >
      {finding && (
        <div
          className="flex flex-wrap items-center gap-2 border-b px-5 py-2 text-xs text-muted-foreground"
          data-testid="finding-drawer-meta"
        >
          <span
            className={cn(
              'rounded-full px-2 py-0.5 font-medium',
              STATUS_CHIP_CLASSES[finding.status]
            )}
          >
            {t(/* i18n-dynamic */ STATUS_LABEL_KEYS[finding.status])}
          </span>
          {finding.orgName && <EntityLink kind="org" id={finding.orgId} name={finding.orgName} tone="muted" />}
          <span>
            {t('longTail.fleet.FindingDrawer.meta.firstSeen', {
              when: formatRelativeTime(new Date(finding.firstSeenAt)),
            })}
          </span>
          <span>
            {t('longTail.fleet.FindingDrawer.meta.lastSeen', {
              when: formatRelativeTime(new Date(finding.lastSeenAt)),
            })}
          </span>
        </div>
      )}

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4" data-testid="finding-drawer-body">
          {isLoading && (
            <div className="flex items-center justify-center p-10" data-testid="finding-drawer-loading">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          )}

          {error && (
            <div
              className="rounded-lg border border-destructive/40 bg-destructive/10 p-4"
              data-testid="finding-drawer-error"
            >
              <div className="flex items-center gap-2 text-destructive">
                <XCircle className="h-4 w-4 shrink-0" />
                <span className="text-sm font-medium">{error}</span>
              </div>
            </div>
          )}

          {finding && !error && (
            <div className="space-y-6">
              {finding.status === 'resolved' && (
                <section
                  data-testid="finding-resolved-note"
                  className="rounded-lg border bg-muted/30 p-3"
                >
                  <h3 className="mb-1 text-sm font-semibold">
                    {t('longTail.fleet.FindingDrawer.resolvedNote.heading')}
                  </h3>
                  <p className="text-sm text-muted-foreground">
                    {t('longTail.fleet.FindingDrawer.resolvedNote.body')}
                  </p>
                  {finding.resolutionReason && (
                    <p
                      className="mt-1 text-sm text-muted-foreground"
                      data-testid="finding-resolved-reason"
                    >
                      {t('longTail.fleet.FindingDrawer.resolvedNote.reason', {
                        reason: RESOLUTION_REASON_LABEL_KEYS[finding.resolutionReason]
                          ? t(/* i18n-dynamic */ RESOLUTION_REASON_LABEL_KEYS[finding.resolutionReason])
                          : finding.resolutionReason,
                      })}
                    </p>
                  )}
                </section>
              )}

              {finding.summary && (
                <section>
                  <h3 className="mb-2 text-sm font-semibold">
                    {t('longTail.fleet.FindingDrawer.summaryHeading')}
                  </h3>
                  <p className="text-sm text-muted-foreground">{finding.summary}</p>
                </section>
              )}

              {finding.dismissNotes && (
                <section>
                  <h3 className="mb-2 text-sm font-semibold">
                    {t('longTail.fleet.FindingDrawer.dismissNotesHeading')}
                  </h3>
                  <p className="text-sm text-muted-foreground">{finding.dismissNotes}</p>
                </section>
              )}

              {hasEvidence(finding.evidence) && (
                <section>
                  <h3 className="mb-2 text-sm font-semibold">
                    {t('longTail.fleet.FindingDrawer.evidenceHeading')}
                  </h3>
                  <FindingEvidence kind={finding.kind} evidence={finding.evidence} members={finding.members} />
                </section>
              )}

              {/* The list's bulk bar sticks to the top of this scrolling body
                  (from sm up; below it the bar is pinned to the viewport
                  bottom), so a selection's actions stay in view while the
                  rows scroll. */}
              <section data-testid="finding-drawer-members" className={MEMBERS_SECTION}>
                <h3 className="mb-2 text-sm font-semibold">
                  {t('longTail.fleet.FindingDrawer.membersHeading')}
                </h3>
                <FindingMembersList findingId={finding.id} orgId={finding.orgId} />
              </section>

              <section>
                <h3 className="mb-2 text-sm font-semibold">
                  {t('longTail.fleet.FindingDrawer.runsHeading')}
                </h3>
                {runsFailedFor === finding.id && (
                  <div className="mb-2">
                    <ReadFailed
                      message={t('longTail.fleet.FindingDrawer.errors.runsFailed')}
                      onRetry={() => setRunsRetry((n) => n + 1)}
                      retrying={runsReading}
                      testId="finding-runs-stale"
                      retryTestId="finding-runs-stale-retry"
                    />
                  </div>
                )}
                {finding.runs.length === 0 ? runsFailedFor !== finding.id && (
                  <p className="text-sm text-muted-foreground" data-testid="finding-runs-empty">
                    {t('longTail.fleet.FindingDrawer.runsEmpty')}
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {finding.runs.map((run) => (
                      <li
                        key={run.id}
                        data-testid={`finding-run-${run.id}`}
                      >
                        <button
                          type="button"
                          onClick={() => onOpenRun?.(run.id)}
                          aria-haspopup="dialog"
                          data-testid={`finding-run-open-${run.id}`}
                          className="flex w-full flex-wrap items-center gap-2 rounded-md border p-2 text-left text-xs transition-colors hover:bg-muted/50"
                        >
                        <span
                          className={cn(
                            'rounded-full px-2 py-0.5 font-medium',
                            RUN_STATUS_CHIP_CLASSES[run.status] ?? 'bg-muted text-muted-foreground'
                          )}
                        >
                          {t(/* i18n-dynamic */ RUN_STATUS_LABEL_KEYS[run.status])}
                        </span>
                        <span className="text-muted-foreground">
                          {fixWords(t, run)}
                        </span>
                        <span className="text-muted-foreground">
                          {t('longTail.fleet.FindingDrawer.runCounts', {
                            succeeded: formatNumber(run.succeededCount),
                            failed: formatNumber(run.failedCount),
                            skipped: formatNumber(run.skippedCount),
                            targets: formatNumber(run.targetCount),
                          })}
                        </span>
                        <span className="ml-auto text-muted-foreground">
                          {formatRelativeTime(new Date(run.completedAt ?? run.createdAt))}
                        </span>
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          )}
        </div>

        {/* Actions */}
        {finding && !error && offersAnything && (
          <div className="border-t px-5 py-4">
            {showDismiss && canDismiss && (
              <div className="mb-3 rounded-md border bg-muted/30 p-3" data-testid="finding-dismiss-popover">
                <label
                  htmlFor="finding-dismiss-notes"
                  className="mb-1 block text-xs font-medium"
                >
                  {t('longTail.fleet.FindingDrawer.dismiss.notesLabel')}
                </label>
                <textarea
                  id="finding-dismiss-notes"
                  data-testid="finding-dismiss-notes"
                  value={dismissNotes}
                  onChange={(e) => setDismissNotes(e.target.value)}
                  rows={3}
                  maxLength={2000}
                  placeholder={t('longTail.fleet.FindingDrawer.dismiss.notesPlaceholder')}
                  className="w-full rounded-md border bg-background p-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                />
                <div className="mt-2 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => { setShowDismiss(false); setDismissNotes(''); }}
                    data-testid="finding-dismiss-cancel"
                    className="rounded-md border px-3 py-1.5 text-xs transition-colors hover:bg-muted"
                  >
                    {t('actions.cancel')}
                  </button>
                  <button
                    type="button"
                    onClick={() => runLifecycle('dismiss', dismissNotes.trim())}
                    disabled={dismissNotes.trim().length === 0 || busy}
                    data-testid="finding-dismiss-confirm"
                    className="rounded-md bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground transition-colors hover:bg-destructive/90 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {t('longTail.fleet.FindingDrawer.dismiss.confirm')}
                  </button>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              {canRemediate && (
                <div className="flex flex-col gap-1">
                  <button
                    type="button"
                    onClick={() => onRemediate?.(finding)}
                    data-testid="finding-remediate"
                    disabled={!hasRemediationTargets}
                    title={
                      hasRemediationTargets
                        ? undefined
                        : t('longTail.fleet.FindingDrawer.actions.remediateDisabledReason')
                    }
                    aria-describedby={
                      hasRemediationTargets ? undefined : 'finding-remediate-disabled-reason'
                    }
                    className="flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-primary"
                  >
                    <Wrench className="h-4 w-4" />
                    {t('longTail.fleet.FindingDrawer.actions.remediate', { count: finding.deviceCount })}
                  </button>
                  {!hasRemediationTargets && (
                    <p
                      id="finding-remediate-disabled-reason"
                      data-testid="finding-remediate-disabled-reason"
                      className="text-xs text-muted-foreground"
                    >
                      {t('longTail.fleet.FindingDrawer.actions.remediateDisabledReason')}
                    </p>
                  )}
                </div>
              )}

              {canAcknowledge && (
                <button
                  type="button"
                  onClick={() => runLifecycle('acknowledge')}
                  disabled={busy}
                  data-testid="finding-ack"
                  className="rounded-md border px-3 py-2 text-sm transition-colors hover:bg-muted disabled:opacity-50"
                >
                  {t('longTail.fleet.FindingDrawer.actions.acknowledge')}
                </button>
              )}

              {canDismiss && (
                <button
                  type="button"
                  onClick={() => setShowDismiss((v) => !v)}
                  disabled={busy}
                  data-testid="finding-dismiss"
                  className="rounded-md border px-3 py-2 text-sm transition-colors hover:bg-muted disabled:opacity-50"
                >
                  {t('longTail.fleet.FindingDrawer.actions.dismiss')}
                </button>
              )}

              {canReopen && (
                <button
                  type="button"
                  onClick={() => runLifecycle('reopen')}
                  disabled={busy}
                  data-testid="finding-reopen"
                  className="rounded-md border px-3 py-2 text-sm transition-colors hover:bg-muted disabled:opacity-50"
                >
                  {t('longTail.fleet.FindingDrawer.actions.reopen')}
                </button>
              )}

              {busy && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
            </div>
          </div>
        )}
    </Drawer>
    {discardDialog}
    </>
  );
}
