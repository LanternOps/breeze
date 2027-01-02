/**
 * Wisp autonomy ladder W02 (#12956, wave map C10): what Wisp proposed in one
 * organization, what became of it, and the fixes paused by a failure.
 *
 * - The report and the paused attempts are read from two endpoints; the paused
 *   list pages on its own ("Show more"), independent of the report window.
 * - A caller restricted to some sites gets `{ withheld: 'site_restricted' }`
 *   from both, as the measured band does; that is said plainly, not as an error.
 * - Acknowledging failures (`WispTrustAcknowledgeDialog`) sends exactly the
 *   attempts shown and ticked. Afterwards the section re-reads both endpoints
 *   and shows what the server says: an attempt is never hidden as acknowledged
 *   on the strength of the click alone.
 * - Text is for a person: an operation key, an id or a code never reaches it.
 * - Only a viewer who can acknowledge is offered it: `ai_agents:write`, in an
 *   organization or partner session (the server refuses a system session and a
 *   viewer without the permission before any step-up). Anyone else sees the
 *   paused attempts and a sentence saying why there is no control.
 * - A later page answered `withheld` (the caller's sites changed) switches the
 *   whole section to the withheld state, and an acknowledgement answered after
 *   the organization changed is not applied to the one now shown.
 * - The pilot row (the one whose `promotion` is non-null, W03a) carries the
 *   promotion block (`WispTrustPromotion`); an older API sends no promotion
 *   and gets no block. Whether a request is waiting, and whether this viewer
 *   can make one, come from the report on every read; this section keeps no
 *   memory of a request of its own.
 *
 * A report, not a settings page (docs/agents/settings.md rule 2): nothing here
 * is a setting.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { WISP_ACKNOWLEDGE_MAX_ATTEMPTS, WISP_PILOT_OP_KEY } from '@breeze/shared';
import type {
  AiAgentImpactWindow,
  WispAcknowledgeResponse,
  WispTrustCounts,
  WispTrustOperationRow,
} from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { useWispServerState } from '@/lib/wispVisibility';
import { formatNumber } from '@/lib/i18n/format';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatRelativeTime } from '@/lib/utils';
import { listRowSelection } from '../shared/list/rowSelection';
import { SelectPageBox, SelectRowBox } from '../shared/list/SelectBoxes';
import { useListSelection } from '../shared/list/useListSelection';
import { parseWispSuspensionPage, parseWispTrustReport, type ParsedWispAttempt, type ParsedWispTrustReport } from '@/lib/wispTrustReport';
import WispTrustAcknowledgeDialog from './WispTrustAcknowledgeDialog';
import WispTrustPromotion from './WispTrustPromotion';
import WispTrustUnattended from './WispTrustUnattended';

/** The pilot operation, the one kind of fix with its own name. */
const RESTART_SERVICE_OP_KEY = 'manage_services:restart';

const COUNT_GROUPS: ReadonlyArray<{ key: 'proposals' | 'outcomes' | 'held'; counts: ReadonlyArray<keyof WispTrustCounts> }> = [
  {
    key: 'proposals',
    counts: ['proposed', 'notSent', 'awaitingApproval', 'acceptedByPerson', 'acceptedByPolicy', 'declined', 'expiredOrWithdrawn'],
  },
  { key: 'outcomes', counts: ['done', 'failed', 'indeterminate', 'notRunRunning', 'notRunUnconfirmed', 'notRunWithdrawn', 'notRunNotDelivered', 'notRunOther'] },
  { key: 'held', counts: ['held', 'didNotHold', 'unknown', 'checking', 'notChecked'] },
];

type ReportDto = Exclude<ParsedWispTrustReport, { withheld: 'site_restricted' }>;
type ReportState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'withheld' }
  | { status: 'ready'; dto: ReportDto };

type PausedState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'withheld' }
  | {
    status: 'ready';
    items: ParsedWispAttempt[];
    next: { adverseAt: string; intentId: string } | null;
    more: 'idle' | 'loading' | 'error';
    /** Attempts the server sent that this page could not read; never shown as "nothing paused". */
    dropped: number;
  };

const attemptId = (item: ParsedWispAttempt) => item.intentId;

/** What the last acknowledgement came back with; `unread` when its 2xx body could not be read. */
type Notice = WispAcknowledgeResponse | 'unread';
/** An acknowledgement in progress, frozen when the dialog opened. */
type Acknowledging = { orgId: string; opKey: string; opLabel: string; attempts: ParsedWispAttempt[] };

/** Reads `{ data }` from a GET; a failed or unreadable response throws. */
async function readData(url: string): Promise<unknown> {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw new Error(`wisp_trust_load_failed_${response.status}`);
  const body = (await response.json().catch(() => null)) as { data?: unknown } | null;
  if (!body || typeof body !== 'object' || !('data' in body)) throw new Error('wisp_trust_load_malformed');
  return body.data;
}

/**
 * The caller's own active Wisp grant that reaches `orgId`: the one for this
 * organization, else a partner-wide one. The report needs it to say what level
 * the pilot acts at. A refused or unreadable answer (an organization-scope
 * caller, Wisp off) is "none": the report is then read without it.
 */
async function resolveGrantId(orgId: string): Promise<string | null> {
  try {
    const response = await fetchWithAuth('/wisp/grants', { skipOrgIdInjection: true });
    if (!response.ok) return null;
    const body = (await response.json().catch(() => null)) as { grants?: unknown } | null;
    if (!body || !Array.isArray(body.grants)) return null;
    const live = body.grants.filter((g): g is { id: string; orgId: string | null; status: string } => {
      if (!g || typeof g !== 'object') return false;
      const r = g as Record<string, unknown>;
      return typeof r.id === 'string' && r.status === 'active' && (r.orgId === null || typeof r.orgId === 'string');
    });
    return (live.find((g) => g.orgId === orgId) ?? live.find((g) => g.orgId === null))?.id ?? null;
  } catch {
    return null;
  }
}

function suspensionsUrl(orgId: string, cursor: { adverseAt: string; intentId: string } | null): string {
  const base = `/ai/agents/wisp-trust/suspensions?orgId=${encodeURIComponent(orgId)}`;
  return cursor ? `${base}&cursor=${encodeURIComponent(`${cursor.adverseAt}|${cursor.intentId}`)}` : base;
}

export interface WispTrustSectionProps {
  window: AiAgentImpactWindow;
}

export default function WispTrustSection({ window: windowDays }: WispTrustSectionProps) {
  const { t } = useTranslation('settings');
  const orgId = useOrgStore((s) => s.currentOrgId);
  // The organization shown now, for callbacks that outlive a switch.
  const shownOrgId = useRef(orgId);
  shownOrgId.current = orgId;
  const jwt = useJwtClaims();
  // Where the server has Wisp off, /wisp/grants only answers 404: skip it (the report reads fine without a grant).
  const wispState = useWispServerState();
  const { permissions, can } = usePermissions();
  /** Why this viewer is offered no acknowledge control; null when they are. Unknown yet: no control, no sentence. */
  const ackUnavailable: 'systemScope' | 'noWrite' | 'unknown' | null =
    jwt.status !== 'resolved' ? 'unknown'
      : jwt.claims.scope === 'system' ? 'systemScope'
        : permissions === undefined ? 'unknown'
          : can('ai_agents', 'write') ? null : 'noWrite';
  /** Requesting or removing a promotion needs `ai_agents:write`; the server decides the rest. */
  const canManagePromotion = permissions !== undefined && can('ai_agents', 'write');
  const [report, setReport] = useState<ReportState>({ status: 'loading' });
  const [paused, setPaused] = useState<PausedState>({ status: 'loading' });
  const selection = useListSelection<ParsedWispAttempt>({ getRowId: attemptId, resetKey: `${orgId ?? ''}|${windowDays}` });
  // For answers that arrive later.
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const [acknowledging, setAcknowledging] = useState<Acknowledging | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  // Each load has a number; a response for an older one (org or window changed) is dropped.
  const loadSeq = useRef(0);

  // Another organization or window: an open acknowledgement and the last
  // notice belong to what was shown before. (A reload after an acknowledgement
  // keeps both: the notice describes it.)
  useEffect(() => {
    setAcknowledging(null);
    setNotice(null);
  }, [orgId, windowDays]);

  useEffect(() => {
    if (!orgId || wispState === 'loading') return;
    const seq = ++loadSeq.current;
    const current = () => seq === loadSeq.current;
    setReport({ status: 'loading' });
    setPaused({ status: 'loading' });
    selectionRef.current.clear();
    (wispState === 'off' ? Promise.resolve(null) : resolveGrantId(orgId))
      .then((grantId) => {
        if (!current()) return undefined;
        const grantQuery = grantId ? `&grantId=${encodeURIComponent(grantId)}` : '';
        return readData(`/ai/agents/wisp-trust?orgId=${encodeURIComponent(orgId)}&window=${windowDays}${grantQuery}`);
      })
      .then((raw) => {
        if (!current()) return;
        const parsed = parseWispTrustReport(raw);
        if (!parsed) setReport({ status: 'error' });
        else if ('withheld' in parsed) setReport({ status: 'withheld' });
        else setReport({ status: 'ready', dto: parsed });
      })
      .catch((err: unknown) => {
        if (!current()) return;
        console.error('[wisp-trust] report load failed', err);
        setReport({ status: 'error' });
      });
    readData(suspensionsUrl(orgId, null))
      .then((raw) => {
        if (!current()) return;
        const page = parseWispSuspensionPage(raw);
        if (!page) setPaused({ status: 'error' });
        else if ('withheld' in page) setPaused({ status: 'withheld' });
        else {
          setPaused({ status: 'ready', items: page.items, next: page.next, more: 'idle', dropped: page.dropped });
          // Everything on the first page starts ticked; a person can untick.
          selectionRef.current.clear();
          selectionRef.current.togglePage(page.items);
        }
      })
      .catch((err: unknown) => {
        if (!current()) return;
        console.error('[wisp-trust] paused fixes load failed', err);
        setPaused({ status: 'error' });
      });
  }, [orgId, windowDays, reloadToken, wispState]);

  const reload = useCallback(() => setReloadToken((n) => n + 1), []);

  const showMore = async () => {
    if (!orgId || paused.status !== 'ready' || !paused.next || paused.more === 'loading') return;
    const seq = loadSeq.current;
    setPaused({ ...paused, more: 'loading' });
    try {
      const page = parseWispSuspensionPage(await readData(suspensionsUrl(orgId, paused.next)));
      if (seq !== loadSeq.current) return;
      if (page && 'withheld' in page) {
        // The caller may no longer see the whole organization: nothing read
        // earlier stays on screen, names and acknowledge controls included.
        setPaused({ status: 'withheld' });
        selectionRef.current.clear();
        setAcknowledging(null);
        return;
      }
      if (!page) throw new Error('wisp_trust_page_malformed');
      setPaused((prev) => {
        if (prev.status !== 'ready') return prev;
        const seen = new Set(prev.items.map((item) => item.intentId));
        // Later pages arrive unticked: a person acknowledges only what they chose.
        return {
          status: 'ready',
          items: [...prev.items, ...page.items.filter((item) => !seen.has(item.intentId))],
          next: page.next,
          more: 'idle',
          dropped: prev.dropped + page.dropped,
        };
      });
    } catch (err) {
      if (seq !== loadSeq.current) return;
      console.error('[wisp-trust] next page failed', err);
      setPaused((prev) => (prev.status === 'ready' ? { ...prev, more: 'error' } : prev));
    }
  };

  /** One name per kind of fix: the pilot by name, the rest numbered in the order shown. */
  const opLabel = useMemo(() => {
    const keys: string[] = [];
    if (report.status === 'ready') for (const row of report.dto.operations) keys.push(row.opKey);
    if (paused.status === 'ready') for (const item of paused.items) if (!keys.includes(item.opKey)) keys.push(item.opKey);
    const labels = new Map<string, string>();
    let other = 0;
    for (const key of keys) {
      labels.set(key, key === RESTART_SERVICE_OP_KEY
        ? t('aiAgentsPage.wispTrust.operation.restartService')
        : t('aiAgentsPage.wispTrust.operation.other', { n: ++other }));
    }
    return (key: string) => labels.get(key) ?? t('aiAgentsPage.wispTrust.operation.other', { n: other + 1 });
  }, [report, paused, t]);

  const pausedGroups = useMemo(() => {
    if (paused.status !== 'ready') return [];
    const groups = new Map<string, ParsedWispAttempt[]>();
    for (const item of paused.items) {
      const list = groups.get(item.opKey) ?? [];
      list.push(item);
      groups.set(item.opKey, list);
    }
    return [...groups.entries()].map(([opKey, items]) => ({ opKey, items }));
  }, [paused]);

  const attemptSentence = (item: ParsedWispAttempt): string => {
    const device = item.deviceName ?? t('aiAgentsPage.wispTrust.suspended.unknownDevice');
    const when = formatRelativeTime(new Date(item.adverseAt));
    if (item.kind === 'unconfirmed') {
      // A device result that arrived after "could not confirm" is said as well, in words.
      const base = t('aiAgentsPage.wispTrust.suspended.unconfirmed', { device, when });
      if (item.lateResult === null) return base;
      return item.lateResult === 'completed'
        ? `${base} ${t('aiAgentsPage.wispTrust.suspended.lateCompleted')}`
        : `${base} ${t('aiAgentsPage.wispTrust.suspended.lateFailed')}`;
    }
    return item.kind === 'did_not_hold'
      ? t('aiAgentsPage.wispTrust.suspended.didNotHold', { device, when })
      : t('aiAgentsPage.wispTrust.suspended.failed', { device, when });
  };

  const renderCounts = (counts: WispTrustCounts, testIdPrefix: string) => (
    <div className="grid gap-3 sm:grid-cols-3">
      {COUNT_GROUPS.map((group) => (
        <div key={group.key}>
          <p className="text-xs font-medium text-muted-foreground">{t(/* i18n-dynamic */ `aiAgentsPage.wispTrust.groups.${group.key}`)}</p>
          <dl className="mt-1 space-y-0.5 text-sm">
            {group.counts.map((key) => (
              <div key={key} className="flex justify-between gap-3" data-testid={`${testIdPrefix}-count-${key}`}>
                <dt className="text-muted-foreground">{t(/* i18n-dynamic */ `aiAgentsPage.wispTrust.columns.${key}`)}</dt>
                <dd className="font-medium tabular-nums">{formatNumber(counts[key])}</dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
    </div>
  );

  const renderGraduation = (row: WispTrustOperationRow, index: number) => {
    const g = row.graduation;
    if (!g) return null;
    return (
      <p className="mt-2 text-xs text-muted-foreground" data-testid={`wisp-trust-bar-${index}`}>
        {/* A promotion is people's; Wisp's own count against the bar and its blocker are shown either way.
            The pilot row's promotion is said in its promotion block (W03a), and never by the policy
            sentence, which would contradict "unattended action is off" — not even when the block
            could not be read. */}
        {g.promoted && !row.promotion && row.opKey !== WISP_PILOT_OP_KEY && <>{t('aiAgentsPage.wispTrust.bar.promoted')} </>}
        {t('aiAgentsPage.wispTrust.bar.progress', { verified: formatNumber(g.assessmentVerified), bar: formatNumber(g.bar) })}
        {g.blockedReason && (
          <> {t(/* i18n-dynamic */ `aiAgentsPage.wispTrust.bar.blocked.${g.blockedReason}`)}</>
        )}
      </p>
    );
  };

  const body = () => {
    if (!orgId) {
      return <p className="text-sm text-muted-foreground" data-testid="wisp-trust-no-org">{t('aiAgentsPage.wispTrust.noOrg')}</p>;
    }
    if (report.status === 'withheld' || paused.status === 'withheld') {
      return <p className="text-sm text-muted-foreground" data-testid="wisp-trust-withheld">{t('aiAgentsPage.wispTrust.withheld')}</p>;
    }
    return (
      <>
        {report.status === 'loading' && (
          <p className="text-sm text-muted-foreground" data-testid="wisp-trust-loading">{t('aiAgentsPage.wispTrust.loading')}</p>
        )}
        {report.status === 'error' && (
          <div className="flex flex-wrap items-center gap-3" data-testid="wisp-trust-error">
            <p className="text-sm text-destructive">{t('aiAgentsPage.wispTrust.error')}</p>
            <button type="button" className="rounded-md border px-3 py-1.5 text-sm" onClick={reload} data-testid="wisp-trust-retry">
              {t('aiAgentsPage.wispTrust.retry')}
            </button>
          </div>
        )}
        {report.status === 'ready' && renderReport(report.dto)}
        {renderPaused()}
      </>
    );
  };

  const renderNotes = (dto: ReportDto) => (
    <>
      {dto.droppedOperations > 0 && (
        <p className="text-xs text-destructive" data-testid="wisp-trust-dropped-operations">
          {t('aiAgentsPage.wispTrust.droppedOperations', { n: formatNumber(dto.droppedOperations) })}
        </p>
      )}
      {dto.unclassified > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="wisp-trust-unclassified">
          {t('aiAgentsPage.wispTrust.unclassified', { n: formatNumber(dto.unclassified) })}
        </p>
      )}
      {dto.legacyRowsOmitted > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="wisp-trust-legacy-omitted">
          {t('aiAgentsPage.wispTrust.legacyOmitted', { n: formatNumber(dto.legacyRowsOmitted) })}
        </p>
      )}
    </>
  );

  const renderReport = (dto: ReportDto) => {
    if (dto.totals.proposed === 0 && dto.operations.length === 0) {
      return (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground" data-testid="wisp-trust-empty">{t('aiAgentsPage.wispTrust.empty')}</p>
          {renderNotes(dto)}
        </div>
      );
    }
    return (
      <div className="space-y-4">
        <div className="rounded-md border p-3" data-testid="wisp-trust-totals">
          <p className="mb-2 text-sm font-medium">{t('aiAgentsPage.wispTrust.totals')}</p>
          {renderCounts(dto.totals, 'wisp-trust-totals')}
        </div>
        {dto.operations.map((row, index) => (
          <div key={row.opKey} className="rounded-md border p-3" data-testid={`wisp-trust-row-${index}`}>
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-sm font-medium" data-testid={`wisp-trust-row-label-${index}`}>{opLabel(row.opKey)}</p>
              {row.adverseCount > 0 && (
                <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-xs text-destructive" data-testid={`wisp-trust-row-paused-${index}`}>
                  {t('aiAgentsPage.wispTrust.pausedBadge')}
                </span>
              )}
            </div>
            {renderCounts(row.counts, `wisp-trust-row-${index}`)}
            {renderGraduation(row, index)}
            {row.promotion && (
              <WispTrustPromotion
                orgId={dto.orgId}
                promotion={row.promotion}
                canWrite={canManagePromotion}
                onChanged={reload}
              />
            )}
            {row.promotion && row.opKey === WISP_PILOT_OP_KEY && (
              <WispTrustUnattended orgId={dto.orgId} opKey={row.opKey} windowDays={dto.windowDays} promotion={row.promotion} counts={row.counts} />
            )}
          </div>
        ))}
        {renderNotes(dto)}
      </div>
    );
  };

  const renderPaused = () => {
    if (paused.status === 'loading' || paused.status === 'withheld') return null;
    const retry = (
      <button type="button" className="rounded-md border px-3 py-1.5 text-sm" onClick={reload} data-testid="wisp-trust-suspended-retry">
        {t('aiAgentsPage.wispTrust.retry')}
      </button>
    );
    if (paused.status === 'error') {
      return (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <p className="text-sm text-destructive" data-testid="wisp-trust-suspended-error">{t('aiAgentsPage.wispTrust.suspended.error')}</p>
          {retry}
        </div>
      );
    }
    // The report says a fix is paused, or attempts could not be read: never "nothing paused".
    const reportSaysPaused = report.status === 'ready' && report.dto.operations.some((row) => row.adverseCount > 0);
    const incomplete = paused.dropped > 0 || (paused.items.length === 0 && reportSaysPaused);
    return (
      <div className="mt-5 space-y-3" data-testid="wisp-trust-suspended">
        <h3 className="text-sm font-semibold">{t('aiAgentsPage.wispTrust.suspended.heading')}</h3>
        {notice === 'unread' && (
          <p role="status" className="text-sm" data-testid="wisp-trust-ack-notice">{t('aiAgentsPage.wispTrust.ack.sentUnread')}</p>
        )}
        {notice && notice !== 'unread' && (
          <p role="status" className="text-sm" data-testid="wisp-trust-ack-notice">
            {t('aiAgentsPage.wispTrust.ack.done', { n: formatNumber(notice.acknowledged.length) })}
            {notice.alreadyAcknowledged.length > 0 && (
              <> {t('aiAgentsPage.wispTrust.ack.alreadyAcknowledged', { n: formatNumber(notice.alreadyAcknowledged.length) })}</>
            )}
            {notice.stillSuspended && <> {t('aiAgentsPage.wispTrust.ack.stillSuspended')}</>}
          </p>
        )}
        {incomplete && (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm text-destructive" data-testid="wisp-trust-suspended-incomplete">{t('aiAgentsPage.wispTrust.suspended.incomplete')}</p>
            {retry}
          </div>
        )}
        {pausedGroups.length === 0 && !incomplete && (
          <p className="text-sm text-muted-foreground" data-testid="wisp-trust-suspended-none">{t('aiAgentsPage.wispTrust.suspended.none')}</p>
        )}
        {pausedGroups.length > 0 && (ackUnavailable === 'systemScope' || ackUnavailable === 'noWrite') && (
          <p className="text-sm text-muted-foreground" data-testid="wisp-trust-ack-unavailable">
            {ackUnavailable === 'systemScope' ? t('aiAgentsPage.wispTrust.ack.systemScope') : t('aiAgentsPage.wispTrust.ack.noWrite')}
          </p>
        )}
        <span role="status" className="sr-only">{selection.announcement}</span>
        {pausedGroups.map((group, index) => {
          const chosen = group.items.filter((item) => selection.isSelected(item.intentId));
          // An acknowledgement is for one kind of fix, and takes so many attempts.
          const ticks = listRowSelection(selection, {
            rows: group.items,
            getRowId: attemptId,
            rowLabel: attemptSentence,
            limit: { max: WISP_ACKNOWLEDGE_MAX_ATTEMPTS, reason: t('aiAgentsPage.wispTrust.ack.max', { max: WISP_ACKNOWLEDGE_MAX_ATTEMPTS }) },
          });
          const full = chosen.length >= WISP_ACKNOWLEDGE_MAX_ATTEMPTS;
          return (
            <div key={group.opKey} className="rounded-md border border-destructive/40 p-3" data-testid={`wisp-trust-suspended-${index}`}>
              <p className="text-sm font-medium">{opLabel(group.opKey)}</p>
              <p className="mt-1 text-sm text-muted-foreground">{t('aiAgentsPage.wispTrust.suspended.label')}</p>
              {ackUnavailable === null && (
                <div className="mt-2">
                  <SelectPageBox selection={ticks} testId={`wisp-trust-select-all-${index}`} label={t('common:list.selection.selectAll')} />
                </div>
              )}
              <ul className="mt-2 space-y-1">
                {group.items.map((item) => {
                  const sentence = attemptSentence(item);
                  return (
                    <li key={item.intentId} data-testid={`wisp-trust-attempt-${item.intentId}`} data-kind={item.kind}>
                      {ackUnavailable === null ? (
                        <label className="flex select-none items-start gap-2 text-sm">
                          <SelectRowBox row={item} id={item.intentId} selection={ticks} testId={`wisp-trust-attempt-select-${item.intentId}`} />
                          <span title={formatDateTime(item.adverseAt)}>{sentence}</span>
                        </label>
                      ) : (
                        <span className="text-sm" title={formatDateTime(item.adverseAt)}>{sentence}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
              {ackUnavailable === null && full && (
                <p className="mt-1 text-xs text-muted-foreground">{t('aiAgentsPage.wispTrust.ack.max', { max: WISP_ACKNOWLEDGE_MAX_ATTEMPTS })}</p>
              )}
              {ackUnavailable === null && (
                <button
                  type="button"
                  className="mt-3 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
                  disabled={chosen.length === 0}
                  onClick={() => orgId && setAcknowledging({ orgId, opKey: group.opKey, opLabel: opLabel(group.opKey), attempts: chosen })}
                  data-testid={`wisp-trust-ack-${index}`}
                >
                  {t('aiAgentsPage.wispTrust.ack.button', { n: formatNumber(chosen.length) })}
                </button>
              )}
            </div>
          );
        })}
        {paused.next && (
          <button
            type="button"
            className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50"
            disabled={paused.more === 'loading'}
            onClick={() => void showMore()}
            data-testid="wisp-trust-suspended-more"
          >
            {t('aiAgentsPage.wispTrust.suspended.more')}
          </button>
        )}
        {paused.more === 'error' && (
          <p className="text-sm text-destructive" data-testid="wisp-trust-suspended-more-error">{t('aiAgentsPage.wispTrust.suspended.moreError')}</p>
        )}
      </div>
    );
  };

  return (
    <section className="space-y-3 rounded-lg border bg-card p-5" data-testid="wisp-trust-section">
      <div>
        <h2 className="text-base font-semibold">{t('aiAgentsPage.wispTrust.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('aiAgentsPage.wispTrust.intro')}</p>
      </div>
      {body()}
      {acknowledging && (
        <WispTrustAcknowledgeDialog
          open
          orgId={acknowledging.orgId}
          opKey={acknowledging.opKey}
          opLabel={acknowledging.opLabel}
          attempts={acknowledging.attempts}
          describe={attemptSentence}
          onClose={() => setAcknowledging(null)}
          onChanged={() => {
            setAcknowledging(null);
            setNotice(null);
            reload();
          }}
          onAcknowledged={(result) => {
            // Answered after the organization changed: it describes an
            // organization no longer shown, so nothing here changes.
            if (shownOrgId.current !== acknowledging.orgId) return;
            setAcknowledging(null);
            setNotice(result ?? 'unread');
            // Re-read, never subtract: what the server now holds is what is shown.
            reload();
          }}
        />
      )}
    </section>
  );
}
