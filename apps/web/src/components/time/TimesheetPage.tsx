import { usePermissions } from '../../lib/permissions';
import BillingOutcome, { type BillingOutcomeStamp } from './BillingOutcome';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { sourceBadgeLabelKey } from './timeEntrySource';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { runAction, ActionError, handleActionError } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import AccessDenied from '../shared/AccessDenied';
import ReadFailed from '../shared/ReadFailed';
import { useListFocus } from '../shared/list/useListFocus';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromThrown } from '../shared/states/loadError';
import { readBody } from '../shared/states/useRead';
import { PageHeader } from '../shared/PageHeader';
import TicketQuickTimeEntry, { type LoggedTime } from '../tickets/TicketQuickTimeEntry';
import { scrollWithinNearest } from '../../lib/scrollWithin';
import { localDayOf, timesheetDayOf, timesheetWeekOf } from './timeEntryDay';
import EntryTimesFields, { openTimesEdit, planOf, type TimesEdit } from './EntryTimesFields';
import { refusedField } from './entryTimes';
import { formatMinutes } from '../../lib/timeFormat';
import { formatMoney } from '../billing/shared/format';
import { ApproximateMoneyLine } from '../billing/shared/ApproximateMoneyLine';
import { onTimerChanged, deleteTimeEntryAction } from '../../lib/timerActions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EntityLink } from '../shared/EntityLink';
import { formatDate } from '../../lib/dateTimeFormat';
import { watchOutcome } from '../../lib/billingWrite';
import { isTrustDenial } from '../../lib/trustProbation';
import { requireApiAnswer } from '../../lib/unknownOutcome';
import WorkTypeSelect, { type WorkTypeOption } from '../shared/WorkTypeSelect';
import { useHashState } from '@/lib/useHashState';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { replaceUrl } from '../../lib/replaceUrl';
import { AwaitingApprovalChip, WriteOffHeldButton, isAwaitingApproval } from './HeldEntryControls';
import { laborHours, billedLaborMinutes } from '@breeze/shared';
import { laborBreakdown } from './laborBreakdown';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TsEntry extends BillingOutcomeStamp {
  billingOverridden?: boolean;
  workTypeId?: string | null;
  workType?: WorkTypeOption | null;
  id: string;
  startedAt: string;
  endedAt: string | null;
  durationMinutes: number;
  /** #4628 §3.5 billed quantity after the card's minimum/rounding. Absent or
   *  null on a pre-feature row — then the duration is what bills. */
  billableMinutes?: number | null;
  description: string | null;
  isBillable: boolean;
  hourlyRate: string | null;
  /** Snapshot stamped when the rate was set; null only while hourlyRate is null. */
  currencyCode: string | null;
  /** `billed` locks startedAt/endedAt/isBillable/hourlyRate server-side (409 ENTRY_BILLED
   *  if any of them is PRESENT in a PATCH) — only the description may change. */
  billingStatus?: 'not_billed' | 'billed' | 'no_charge' | 'contract' | 'awaiting_approval';
  /** W06 (#3900) server-stamped provenance. Absent on an API predating the
   *  column — render nothing rather than guessing 'manual'. */
  source?: string | null;
  isApproved: boolean;
  /** Null for a standalone entry (no ticket). */
  ticketId: string | null;
  /** Null for a standalone entry (the timesheet left-joins tickets). */
  ticketNumber: string | null;
  ticketSubject: string | null;
  /** Null for an entry without an organization; absent on an older API. */
  orgId?: string | null;
  orgName?: string | null;
  userName: string;
}

/** The answer to an edit. `approvalReset`: the entry was approved, and no longer is. */
type SavedEntry = Partial<TsEntry> & { approvalReset?: true };

/** #4628 §3.5 — one line naming the worked time whenever a minimum or the
 *  card's rounding moved the billed quantity. Returns null when they agree.
 *  The rounding itself is the shared labour rule (#9561, `laborHours`); only
 *  the locale key differs from TicketTimeBilling's copy. */
function billedVsWorked(
  t: (key: string, options?: Record<string, unknown>) => string,
  durationMinutes: number | null,
  billableMinutes: number | null | undefined
): string | null {
  const worked = laborHours(durationMinutes ?? 0);
  const billed = laborHours(billedLaborMinutes({ billableMinutes, durationMinutes }));
  if (worked === billed) return null;
  return t('longTail.time.TimesheetPage.billedVsWorked', { worked, billed });
}

interface TsDay {
  date: string;
  totalMinutes: number;
  billableMinutes: number;
  entries: TsEntry[];
}

/** Mirrors the API's `CurrencyAmount` — per-currency, never summed across. */
interface CurrencyAmount {
  currencyCode: string;
  amount: string;
}

interface TsSheet {
  weekStart: string;
  days: TsDay[];
  totals: { totalMinutes: number; billableMinutes: number; billableAmounts: CurrencyAmount[] };
}

interface User {
  id: string;
  name: string;
  email: string;
}

interface EditForm {
  workTypeId: string | null;
  description: string;
  isBillable: boolean;
  hourlyRate: string;
}

// ---------------------------------------------------------------------------
// Hash-state helpers
// ---------------------------------------------------------------------------

function mondayUtc(d: Date): string {
  return timesheetWeekOf(timesheetDayOf(d.toISOString()));
}

/** The date the approximate line asks rates for. A timesheet is HISTORICAL, so
 *  an old week must be converted at that week's rates, not today's — but never
 *  at a future date, because the feed has no rows past today. Hence the earlier
 *  of today (UTC) and the displayed week's end (Sunday). */
function reportingDateForWeek(weekStart: string): string {
  const [y, mo, d] = weekStart.split('-').map(Number);
  const end = new Date(Date.UTC(y, mo - 1, d));
  end.setUTCDate(end.getUTCDate() + 6);
  const weekEnd = end.toISOString().slice(0, 10);
  const todayUtc = new Date().toISOString().slice(0, 10);
  return weekEnd < todayUtc ? weekEnd : todayUtc;
}

function shiftWeek(weekStart: string, delta: number): string {
  const [y, mo, d] = weekStart.split('-').map(Number);
  const base = new Date(Date.UTC(y, mo - 1, d));
  base.setUTCDate(base.getUTCDate() + delta * 7);
  return base.toISOString().slice(0, 10);
}

// Timesheet days are UTC days, so their names are formatted in UTC.
const weekName = (week: string, locale?: string) => formatDate(`${week}T00:00:00Z`, { ...(locale ? { locale } : {}), timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });
const dayLabel = (date: string) => formatDate(`${date}T00:00:00Z`, { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });

// Pure: takes the raw hash (leading `#` already stripped by useHashState, #2421).
function parseHash(hash: string): { week: string; tech: string | null; entry: string | null } {
  let week: string | null = null;
  let tech: string | null = null;
  let entry: string | null = null;
  for (const part of hash.split('&')) {
    if (!part) continue;
    if (part.startsWith('week=')) {
      const v = part.slice('week='.length);
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) week = v;
    } else if (part.startsWith('tech=')) {
      tech = part.slice('tech='.length) || null;
    } else if (part.startsWith('entry=')) {
      entry = part.slice('entry='.length) || null;
    }
  }
  return { week: week ?? mondayUtc(new Date()), tech, entry };
}

function writeHash(week: string, tech: string | null): void {
  const parts: string[] = [`week=${week}`];
  if (tech) parts.push(`tech=${tech}`);
  replaceUrl(`#${parts.join('&')}`);
}

// ---------------------------------------------------------------------------
// Friendly error codes
// ---------------------------------------------------------------------------

const FRIENDLY: Record<string, string> = {
  ADMIN_REQUIRED: 'friendly.adminRequired',
  APPROVED_IMMUTABLE: 'friendly.approvedImmutable',
  NOT_OWN_ENTRY: 'friendly.notOwnEntry',
  ENTRY_BILLED: 'friendly.entryBilledEdit',
  ENTRY_DRAWN_BY_BLOCK: 'friendly.entryDrawnByBlock',
  INVALID_RANGE: 'times.endNotAfterStart',
};

// #8133: refusals of a DELETE. NOT_OWN_ENTRY and ENTRY_BILLED need delete
// wording (the edit copy says "edit"); the rest reuse FRIENDLY.
const DELETE_FRIENDLY: Record<string, string> = {
  ...FRIENDLY,
  NOT_OWN_ENTRY: 'friendly.notOwnEntryDelete',
  ENTRY_BILLED: 'friendly.entryBilled',
  ENTRY_DELETE_LOST: 'friendly.entryDeleteLost',
  ENTRY_NOT_FOUND: 'friendly.entryNotFound',
};

// Why entries were left out of an approval; any other code is "could not be changed".
const SKIP_REASONS: Record<string, string> = {
  ENTRY_RUNNING: 'skipped.running',
  ENTRY_NOT_FOUND: 'skipped.notFound',
};

/** The most entries the API approves in one request. */
const MAX_APPROVE = 200;

/** Select all: ticked when every entry it covers is, half when some are. */
function SelectAll({ ids, selected, onChange, label, visibleLabel, testId }: {
  ids: string[];
  selected: ReadonlySet<string>;
  onChange: (ids: string[], on: boolean) => void;
  label: string;
  visibleLabel?: boolean;
  testId: string;
}) {
  const count = ids.filter((id) => selected.has(id)).length;
  const all = count === ids.length;
  return (
    <label className="inline-flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        checked={all}
        ref={(el) => { if (el) el.indeterminate = count > 0 && !all; }}
        onChange={() => onChange(ids, !all)}
        aria-label={visibleLabel ? undefined : label}
        data-testid={testId}
      />
      {visibleLabel && label}
    </label>
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function TimesheetPage() {
  const { t, i18n } = useTranslation('common');
  const { can } = usePermissions();
  const canManageBilling = can('time_entries', 'manage_billing');
  // #8133: Delete is offered to anyone who can write time entries; the server
  // still decides per entry (own + unapproved, or a manage-all admin) and its
  // refusal is shown through FRIENDLY, exactly as for Edit.
  const canWriteTime = can('time_entries', 'write');
  // The API lets only a manage-all role approve, or change an approved entry.
  const isPlatformAdmin = useAuthStore((s) => s.user?.isPlatformAdmin === true);
  const canApprove = can('*', '*') || isPlatformAdmin;
  // SSR-safe hash adoption lives in the hook (#2421). parseHash's week already
  // falls back to the current Monday; tech → undefined keeps the null default.
  const [week, setWeek] = useHashState<string>(mondayUtc(new Date()), (h) => parseHash(h).week);
  const [tech, setTech] = useHashState<string | null>(null, (h) => parseHash(h).tech ?? undefined);
  const [sheet, setSheet] = useState<TsSheet | null>(null);
  const [users, setUsers] = useState<User[]>([]);
  const [usersFailed, setUsersFailed] = useState(false);
  const [adminDenied, setAdminDenied] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<EditForm>({ workTypeId: null, description: '', isBillable: true, hourlyRate: '' });
  // Start and end, for an entry whose times this person may correct; else null.
  const [timesEdit, setTimesEdit] = useState<TimesEdit | null>(null);
  const [pendingDelete, setPendingDelete] = useState<TsEntry | null>(null);
  // #8133: the entry whose DELETE is in flight. Tracked by id so a request
  // that settles after the view changed only clears its own state, never a
  // confirm the user has since opened for another entry.
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const deletingShown = deletingId !== null && deletingId === pendingDelete?.id;
  // The view on screen NOW, read by requests and mutations when they settle.
  const viewRef = useRef({ week, tech });
  viewRef.current = { week, tech };
  // Log time writes for the person signed in, so it is offered on their own
  // sheet only. A link may name them (`tech=<own id>`).
  const myId = useAuthStore((s) => s.user?.id);
  const isMine = useCallback((who: string | null) => who === null || who === myId, [myId]);
  const canLogTime = canWriteTime && isMine(tech);
  // A person corrects the times of their own finished entries, until those are
  // approved or invoiced.
  const canEditTimes = useCallback(
    (entry: TsEntry): entry is TsEntry & { endedAt: string } =>
      canLogTime && !!entry.endedAt && !entry.isApproved && entry.billingStatus !== 'billed',
    [canLogTime],
  );
  const [logOpen, setLogOpen] = useState(false);
  // The day an entry was just logged on: marked, and brought into view once its
  // week has been read.
  const [loggedDay, setLoggedDay] = useState<string | null>(null);
  const dayToShow = useRef<string | null>(null);
  // The entry a link names (`entry=<id>`): marked, and focused the first time
  // it is on screen.
  const [linkedEntry, setLinkedEntry] = useHashState<string | null>(null, (h) => parseHash(h).entry ?? undefined);
  const focusedLink = useRef<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Monotonic id of the newest in-flight timesheet request (see loadSheet).
  const fetchSeq = useRef(0);
  const [loadError, setLoadError] = useState(false);
  const [denied, setDenied] = useState(false);
  // #14909: the sheet, its ticks, an open edit and an open delete confirm
  // (#8133) belong to one week and technician. Dropped during render, not in an
  // effect, so no frame shows them under the heading of another choice.
  const viewKey = `${week}|${tech ?? ''}`;
  const [shownView, setShownView] = useState(viewKey);
  if (shownView !== viewKey) {
    setShownView(viewKey);
    setSheet(null);
    setSelected(new Set());
    setEditingId(null);
    setPendingDelete(null);
    setLoading(true);
    setLoadError(false);
    setDenied(false);
  }
  const friendly = useCallback((code: string): string | undefined => {
    const key = FRIENDLY[code];
    return key ? t(/* i18n-dynamic */ `longTail.time.TimesheetPage.${key}`) : undefined;
  }, [t]);
  const deleteFriendly = useCallback((code: string): string | undefined => {
    const key = DELETE_FRIENDLY[code];
    return key ? t(/* i18n-dynamic */ `longTail.time.TimesheetPage.${key}`) : undefined;
  }, [t]);

  // Load users once on mount
  const loadUsers = useCallback(async () => {
    try {
      const body = await readBody<{ data?: User[] } | User[]>(await fetchWithAuth('/users'));
      setUsers(Array.isArray(body) ? body : body.data ?? []);
      setUsersFailed(false);
    } catch (err) {
      const error = loadErrorFromThrown(err);
      // A role that may not list the users has no choice of technician: nothing to say.
      setUsersFailed(error !== null && error.kind !== 'forbidden');
    }
  }, []);
  useEffect(() => { void loadUsers(); }, [loadUsers]);

  // Load timesheet when week or tech changes.
  //
  // Latest-request-wins. A deep-linked load (`/time#week=…&tech=…`) fires this
  // twice — once with the SSR-safe defaults (current Monday, own sheet), then
  // again once useHashState adopts the hash (#2421). The `weekStart !== loadWeek`
  // check below only compares a response against its OWN request, so both pass;
  // without a sequence guard the seed response could land last and paint the
  // current week's own hours under a header naming another week and tech.
  //
  // A mutation started in an earlier view asks for a reload of THAT view when it
  // settles; such a request is dropped here (#14909). An earlier load error stays
  // until this read has an outcome, so a stale sheet is never shown unmarked.
  //
  // `keepTicks`: after an edit, ticks on the other rows stay. One on an entry
  // that is no longer in the sheet goes with it.
  const loadSheet = useCallback(async (loadWeek: string, loadTech: string | null, keepTicks = false) => {
    const isShown = () => viewRef.current.week === loadWeek && viewRef.current.tech === loadTech;
    if (!isShown()) return;
    const seq = ++fetchSeq.current;
    const isCurrent = () => seq === fetchSeq.current && isShown();
    setLoading(true);
    try {
      const params = new URLSearchParams({ weekStart: loadWeek });
      if (loadTech) params.set('userId', loadTech);
      const res = await fetchWithAuth(`/time-entries/timesheet?${params.toString()}`);
      if (!isCurrent()) return;
      if (!res.ok) {
        if (res.status === 403 && loadTech) {
          // No admin access to another tech's sheet — fall back to own
          setAdminDenied(true);
          setTech(null);
          writeHash(loadWeek, null);
          // The effect will re-run with tech=null
          return;
        }
        // Own-sheet 403 is a permission state, not a transient failure: it also
        // takes away a sheet that was read earlier.
        if (res.status === 403) {
          setSheet(null);
          setSelected(new Set());
          setLoadError(false);
          setDenied(true);
          return;
        }
        setLoadError(true);
        return;
      }
      const body = await res.json().catch(() => null) as { data?: TsSheet } | null;
      if (!isCurrent()) return;
      // No sheet, or one for another week, is a failed read, not an empty week.
      if (!body?.data || (body.data.weekStart && body.data.weekStart !== loadWeek)) {
        setLoadError(true);
        return;
      }
      setSheet(body.data);
      const listed = new Set(keepTicks ? body.data.days.flatMap((d) => d.entries.map((e) => e.id)) : []);
      setSelected((prev) => new Set([...prev].filter((id) => listed.has(id))));
      setLoadError(false);
      setDenied(false);
    } catch {
      if (!isCurrent()) return;
      setLoadError(true);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSheet(week, tech);
  }, [week, tech, loadSheet]);

  // Subscribe to timer changes
  useEffect(() => {
    return onTimerChanged(() => void loadSheet(week, tech));
  }, [week, tech, loadSheet]);

  useEffect(() => {
    const day = dayToShow.current;
    if (!day || !sheet?.days.some((d) => d.date === day)) return;
    const el = document.getElementById(`timesheet-day-${day}`);
    if (!el) return;
    dayToShow.current = null;
    el.focus({ preventScroll: true });
    scrollWithinNearest(el, { block: 'center' });
  }, [sheet]);

  useEffect(() => {
    if (!linkedEntry) { focusedLink.current = null; return; }
    if (focusedLink.current === linkedEntry) return;
    const el = document.getElementById(`timesheet-entry-${linkedEntry}`);
    if (!el) return;
    focusedLink.current = linkedEntry;
    el.focus({ preventScroll: true });
    scrollWithinNearest(el, { block: 'center' });
  }, [sheet, linkedEntry]);

  // Show the week and day an entry stands on. Not when the person has moved on
  // to somebody else's sheet meanwhile.
  // Not when the person has left the page either: the hash is another page's.
  const onPage = useRef(true);
  useEffect(() => { onPage.current = true; return () => { onPage.current = false; }; }, []);
  // `saved` false: no answer came, so the day is shown but not marked.
  const showEntryDay = useCallback((logged: LoggedTime, saved: boolean) => {
    const now = viewRef.current;
    if (!onPage.current || !isMine(now.tech)) return;
    const day = timesheetDayOf(logged.startedAt);
    const entryWeek = timesheetWeekOf(day);
    setLoggedDay(saved ? day : null);
    dayToShow.current = day;
    if (entryWeek === now.week) {
      void loadSheet(now.week, now.tech);
    } else {
      setWeek(entryWeek);
      writeHash(entryWeek, now.tech);
    }
  }, [isMine, loadSheet]);

  // Navigation helpers
  const leaveLoggedDay = () => { setLoggedDay(null); dayToShow.current = null; setLinkedEntry(null); };
  const goToPrevWeek = useCallback(() => {
    leaveLoggedDay();
    const newWeek = shiftWeek(week, -1);
    setWeek(newWeek);
    writeHash(newWeek, tech);
  }, [week, tech]);

  const goToNextWeek = useCallback(() => {
    leaveLoggedDay();
    const newWeek = shiftWeek(week, 1);
    setWeek(newWeek);
    writeHash(newWeek, tech);
  }, [week, tech]);

  const goToThisWeek = useCallback(() => {
    leaveLoggedDay();
    // mondayUtc(new Date()) buckets by UTC — late-Sunday users west of UTC may land on "next" week; matches the API's UTC day-bucketing.
    const newWeek = mondayUtc(new Date());
    setWeek(newWeek);
    writeHash(newWeek, tech);
  }, [tech]);

  const handleTechChange = useCallback((userId: string) => {
    leaveLoggedDay();
    setLogOpen(false);
    const newTech = userId || null;
    setTech(newTech);
    setAdminDenied(false);
    writeHash(week, newTech);
  }, [week]);

  // Selection
  const toggleSelect = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // What Select all covers: finished, not approved yet, and ticked by a box on
  // the page (a row being edited shows none).
  const approvable = (day: TsDay) => canApprove
    ? day.entries.filter((e) => e.endedAt && !e.isApproved && e.id !== editingId).map((e) => e.id)
    : [];
  const weekApprovable = sheet?.days.flatMap(approvable) ?? [];
  const selectAll = (ids: string[], on: boolean) => setSelected((prev) => {
    const next = new Set(prev);
    for (const id of ids) { if (on) next.add(id); else next.delete(id); }
    return next;
  });
  const tooManySelected = selected.size > MAX_APPROVE
    ? t('longTail.time.TimesheetPage.tooManySelected', { max: MAX_APPROVE })
    : undefined;

  /** What a control says about its entry: ticket, note and duration. */
  const entryName = (entry: TsEntry) => [
    entry.ticketNumber,
    entry.description || entry.ticketSubject || t('longTail.time.TimesheetPage.noDescription'),
    entry.endedAt ? formatMinutes(entry.durationMinutes) : t('longTail.time.TimesheetPage.running'),
  ].filter(Boolean).join(', ');

  // Bulk approve/unapprove. The ref makes two quick presses one request.
  const approving = useRef(false);
  const bulkApprove = useCallback(async (approve: boolean) => {
    const ids = Array.from(selected);
    if (ids.length === 0 || ids.length > MAX_APPROVE || approving.current) return;
    approving.current = true;
    const outcome = watchOutcome();
    try {
      const result = await runAction<{ updated: number; skipped: number; skippedReasons: Record<string, number>; total: number }>({
        request: () => fetchWithAuth('/time-entries/bulk-approve', {
          method: 'POST',
          body: JSON.stringify({ ids, approve }),
        }),
        errorFallback: t('longTail.time.TimesheetPage.errors.bulkApprovalFailed'),
        parseSuccess: (data) => {
          const d = data as { data: { updated: number; skipped: number; skippedReasons: Record<string, number>; total: number } };
          return d.data;
        },
        friendly,
        suppressErrorToast: outcome.suppressErrorToast,
      });
      if (result.skipped > 0) {
        const reasons = Object.entries(result.skippedReasons ?? {})
          .map(([code, count]) => t(/* i18n-dynamic */ `longTail.time.TimesheetPage.${SKIP_REASONS[code] ?? 'skipped.other'}`, { count }))
          .join(', ');
        showToast({ type: 'warning', message: t('longTail.time.TimesheetPage.toasts.bulkSkipped', { updated: result.updated, skipped: result.skipped, reasons }) });
      } else {
        showToast({
          type: 'success',
          message: approve
            ? t('longTail.time.TimesheetPage.toasts.bulkApproved', { count: result.updated })
            : t('longTail.time.TimesheetPage.toasts.bulkUnapproved', { count: result.updated }),
        });
      }
      // Only the submitted ids: by now the ticks may belong to another view.
      setSelected((prev) => new Set(Array.from(prev).filter((id) => !ids.includes(id))));
      void loadSheet(week, tech);
    } catch (err) {
      if (outcome.saidNotKnown()) { void loadSheet(week, tech); return; }
      handleActionError(err, t('longTail.time.TimesheetPage.errors.bulkApprovalFailed'));
    } finally {
      approving.current = false;
    }
  }, [selected, week, tech, loadSheet]);

  // Inline edit
  const editSession = useRef(0);
  const startEdit = useCallback((entry: TsEntry) => {
    // Its box goes while it is edited; a tick nobody sees must not be approved.
    setSelected((prev) => new Set([...prev].filter((id) => id !== entry.id)));
    setEditingId(entry.id);
    setEditForm({
      workTypeId: entry.workTypeId ?? null,
      description: entry.description ?? '',
      isBillable: entry.isBillable,
      hourlyRate: entry.hourlyRate ?? '',
    });
    setTimesEdit(canEditTimes(entry) ? openTimesEdit(entry.id, entry) : null);
    editSession.current += 1;
  }, [canEditTimes]);

  // The entry whose form is on screen NOW, and which opening of it: read when a
  // save settles.
  const editingRef = useRef<string | null>(null);
  editingRef.current = editingId;

  const savingEdit = useRef(false);
  const [saving, setSaving] = useState(false);
  const saveEdit = useCallback(async (entry: TsEntry) => {
    if (savingEdit.current) return;
    // Offered when the form was opened. If the entry was invoiced since, the
    // server says so; new times are never dropped in silence. If it was
    // approved since, they are refused below, so the approval stands.
    const times = timesEdit?.entryId === entry.id ? planOf(timesEdit) : null;
    if (times?.problem) {
      setTimesEdit((cur) => cur && { ...cur, judged: { start: true, end: true } });
      const { field, reason } = times.problem;
      const dayFilled = field === 'start' ? timesEdit?.draft.startDay : timesEdit?.draft.endDay;
      document.getElementById(`timesheet-edit-${field}-${reason === 'skipped' || (reason === 'missing' && dayFilled) ? 'time' : 'day'}-${entry.id}`)?.focus();
      return;
    }
    const newTimes = times?.changed ?? {};
    const timesSent = Object.keys(newTimes).length > 0;
    if (timesSent && entry.isApproved) {
      const refusal = { field: null, message: t('longTail.time.TimesheetPage.friendly.approvedImmutable') };
      setTimesEdit((cur) => cur && { ...cur, refusal });
      return;
    }
    const newDay = newTimes.startedAt ? timesheetDayOf(newTimes.startedAt) : null;
    const newWeek = newDay ? timesheetWeekOf(newDay) : week;
    // The person may have gone to the entry's new week meanwhile.
    const readAgain = () => void loadSheet(viewRef.current.week === newWeek ? newWeek : week, tech, true);
    const session = editSession.current;
    savingEdit.current = true;
    setSaving(true);
    const outcome = watchOutcome();
    // Billed rows (#3776 review #5): the API rejects the PATCH when a locked
    // field is present at all, not just when it changed — send only the
    // description. The locked inputs are disabled in the form for the same reason.
    const body = entry.billingStatus === 'billed'
      ? { description: editForm.description || null, ...newTimes }
      : {
          description: editForm.description || null,
          ...(editForm.workTypeId !== (entry.workTypeId ?? null) ? { workTypeId: editForm.workTypeId } : {}),
          ...(canManageBilling && editForm.isBillable !== entry.isBillable ? { isBillable: editForm.isBillable } : {}),
          ...(canManageBilling && editForm.hourlyRate !== (entry.hourlyRate ?? '') ? { hourlyRate: editForm.hourlyRate === '' ? null : Number(editForm.hourlyRate) } : {}),
          ...newTimes,
        };
    // A refusal of new times is said beside them, while their form is there to
    // say it. A 404 closes the form, and a 401 and a trust denial have their own way.
    const saidInForm = (status: number, answer: unknown) =>
      timesSent && status >= 400 && status < 500 && status !== 401 && status !== 404
      && !isTrustDenial(answer) && onPage.current && editingRef.current === entry.id && editSession.current === session;
    let refusedInForm = false;
    try {
      const saved = await runAction({
        request: () => fetchWithAuth(`/time-entries/${entry.id}`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        }),
        errorFallback: t('longTail.time.TimesheetPage.errors.saveEntryFailed'),
        successMessage: (answer: { data?: SavedEntry }) => {
          // Any edit takes an approval away, also one this page has not read yet.
          const approval = answer.data?.approvalReset ? t('longTail.time.TimesheetPage.toasts.approvalRemoved') : null;
          const withApproval = (sentence: string) => (approval ? `${sentence} ${approval}` : sentence);
          const start = answer.data?.startedAt ?? newTimes.startedAt ?? entry.startedAt;
          const day = timesheetDayOf(start);
          const entryWeek = timesheetWeekOf(day);
          if (newTimes.startedAt && entryWeek !== viewRef.current.week) {
            return withApproval(t('longTail.time.TimesheetPage.toasts.entryMoved', { day: dayLabel(day), week: weekName(entryWeek) }));
          }
          // In the week on screen, but not under the day that was typed.
          if (newTimes.startedAt && day !== localDayOf(new Date(start))) {
            return withApproval(t('longTail.time.TimesheetPage.toasts.entryListed', { day: dayLabel(day) }));
          }
          const updated = t('longTail.time.TimesheetPage.toasts.entryUpdated');
          return approval ? withApproval(`${updated}.`) : updated;
        },
        friendly,
        parseSuccess: (data) => requireApiAnswer(data) as { data?: SavedEntry },
        suppressErrorToast: (status, code, answer) => {
          if (outcome.suppressErrorToast(status, code, answer)) return true;
          refusedInForm = saidInForm(status, answer);
          return refusedInForm;
        },
      });
      setEditingId((cur) => (cur === entry.id ? null : cur));
      if (timesSent) {
        // Until the sheet is read again, Edit must open with what was saved.
        const now = { startedAt: saved.data?.startedAt ?? newTimes.startedAt ?? entry.startedAt, endedAt: saved.data?.endedAt ?? newTimes.endedAt ?? entry.endedAt };
        setSheet((cur) => cur && { ...cur, days: cur.days.map((d) => ({ ...d, entries: d.entries.map((e) => (e.id === entry.id ? { ...e, ...now } : e)) })) });
      }
      readAgain();
    } catch (err) {
      // If it was saved, the row and its form leave this week: say where to look.
      const whereToLook = newDay && newWeek !== week
        ? t('longTail.time.TimesheetPage.toasts.entryMovedNotKnown', { day: dayLabel(newDay), week: weekName(newWeek) })
        : undefined;
      if (outcome.saidNotKnown(whereToLook)) {
        setTimesEdit((cur) => (cur?.entryId === entry.id
          ? { ...cur, resend: [...new Set([...cur.resend, ...(Object.keys(newTimes) as Array<keyof typeof newTimes>)])] }
          : cur));
        readAgain();
        return;
      }
      if (refusedInForm && err instanceof ActionError) {
        const refusal = { field: refusedField(err.code), message: err.message };
        setTimesEdit((cur) => (cur?.entryId === entry.id ? { ...cur, refusal } : cur));
        return;
      }
      handleActionError(err, t('longTail.time.TimesheetPage.errors.saveEntryFailed'));
      // BQ-6: a 404 means the entry was deleted out from under the edit (e.g.
      // by another session) — leaving the form open just edits a ghost row.
      // Exit edit mode and refetch so it disappears from the list.
      if (err instanceof ActionError && err.status === 404) {
        setEditingId((cur) => (cur === entry.id ? null : cur));
        void loadSheet(week, tech, true);
      }
    } finally {
      savingEdit.current = false;
      setSaving(false);
    }
  }, [editForm, timesEdit, canEditTimes, week, tech, loadSheet, canManageBilling, friendly, t]);

  // #8133: delete one entry after the confirm dialog.
  const confirmDelete = useCallback(async () => {
    const entry = pendingDelete;
    if (!entry) return;
    const atWeek = week;
    const atTech = tech;
    let reloadedByTimerEvent = false;
    setDeletingId(entry.id);
    try {
      await deleteTimeEntryAction(
        entry,
        {
          errorFallback: t('longTail.time.TimesheetPage.errors.deleteEntryFailed'),
          successMessage: t('longTail.time.TimesheetPage.toasts.entryDeleted'),
        },
        deleteFriendly,
      );
      // Deleting the running timer fires the timer event, whose listener
      // above has already reloaded the sheet.
      reloadedByTimerEvent = entry.endedAt == null;
      setEditingId((cur) => (cur === entry.id ? null : cur));
      setSelected((prev) => {
        if (!prev.has(entry.id)) return prev;
        const next = new Set(prev);
        next.delete(entry.id);
        return next;
      });
    } catch (err) {
      handleActionError(err, t('longTail.time.TimesheetPage.errors.deleteEntryFailed'));
    } finally {
      // Refetch on success and on failure: a 404 means it is already gone, and
      // a refusal may mean it was approved or invoiced since the sheet loaded.
      // Only for the view the delete started on, and only if it is still the
      // one on screen: after a week/technician switch the newer view has
      // loaded itself, and reloading the old one would paint it over that.
      setDeletingId((cur) => (cur === entry.id ? null : cur));
      setPendingDelete((cur) => (cur?.id === entry.id ? null : cur));
      const now = viewRef.current;
      if (!reloadedByTimerEvent && now.week === atWeek && now.tech === atTech) {
        void loadSheet(atWeek, atTech);
      }
    }
  }, [pendingDelete, deleteFriendly, t, loadSheet, week, tech]);

  // In the language of the text around the date: the server writes English, and so must the first render here.
  const weekLabel = weekName(week, i18n.language);

  const focusRoot = useRef<HTMLDivElement>(null);
  useListFocus(focusRoot, t('longTail.time.TimesheetPage.title'));

  return (
    <div ref={focusRoot} className="flex flex-col gap-4" data-testid="timesheet-page">
      <PageHeader title={t('longTail.time.TimesheetPage.title')} testId="timesheet-header" actions={<>
        <StateRegion label={t('longTail.time.TimesheetPage.selectTechnician')} className="empty:hidden">
        {usersFailed && (
          <ReadFailed message={t('longTail.time.TimesheetPage.techniciansFailed')} onRetry={loadUsers} testId="timesheet-technicians-failed" retryTestId="timesheet-technicians-retry" />
        )}
        {users.length > 0 && (
          <select
            value={tech ?? ''}
            onChange={(e) => handleTechChange(e.target.value)}
            aria-label={t('longTail.time.TimesheetPage.selectTechnician')}
            data-testid="timesheet-tech-select"
            className="h-8 rounded-md border bg-background py-0 pl-2 pr-8 text-sm"
          >
            <option value="">{t('longTail.time.TimesheetPage.myTimesheet')}</option>
            {users.map((u) => (
              <option key={u.id} value={u.id}>{u.name || u.email}</option>
            ))}
          </select>
        )}
        </StateRegion>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={goToPrevWeek}
            data-testid="timesheet-prev-week"
            aria-label={t('longTail.time.TimesheetPage.previousWeek')}
            className="rounded-md border px-2.5 py-1.5 text-sm hover:bg-muted"
          >
            ←
          </button>
          <span className="px-2 text-sm" data-testid="timesheet-week-label">{t('longTail.time.TimesheetPage.weekOf', { week: weekLabel })}</span>
          <button
            type="button"
            onClick={goToNextWeek}
            data-testid="timesheet-next-week"
            aria-label={t('longTail.time.TimesheetPage.nextWeek')}
            className="rounded-md border px-2.5 py-1.5 text-sm hover:bg-muted"
          >
            →
          </button>
          <button
            type="button"
            onClick={goToThisWeek}
            data-testid="timesheet-this-week"
            className="rounded-md border px-2.5 py-1.5 text-sm hover:bg-muted"
          >
            {t('longTail.time.TimesheetPage.thisWeek')}
          </button>
        </div>
        {canLogTime && (
          <button
            type="button"
            onClick={() => setLogOpen((open) => !open)}
            aria-expanded={logOpen}
            data-testid="timesheet-log-time"
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            {t('tickets:ticketTimeBilling.logTime')}
          </button>
        )}
      </>} />

      {canLogTime && logOpen && (
        <section className="w-full max-w-md rounded-lg border bg-card p-4" aria-label={t('tickets:ticketTimeBilling.logTime')} data-testid="timesheet-log-panel">
          <TicketQuickTimeEntry
            chooseTicket
            testIdPrefix="timesheet-log"
            onLogged={(logged, stillOpen) => { if (stillOpen) setLogOpen(false); showEntryDay(logged, true); }}
            onNotKnown={(logged) => showEntryDay(logged, false)}
          />
        </section>
      )}

      {/* Admin notice */}
      {adminDenied && (
        <div
          data-testid="timesheet-admin-notice"
          className="rounded-md border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-800"
        >
          {t('longTail.time.TimesheetPage.adminNotice')}
        </div>
      )}

      {/* Bulk action bar */}
      {selected.size > 0 && (
        <div
          data-testid="timesheet-bulk-bar"
          className="flex items-center gap-3 rounded-md border bg-background px-3 py-2 shadow-xs"
        >
          <span className="text-sm font-medium tabular-nums">{t('longTail.time.TimesheetPage.selectedCount', { count: selected.size })}</span>
          <button
            type="button"
            onClick={() => void bulkApprove(true)}
            disabled={!!tooManySelected}
            title={tooManySelected}
            data-testid="timesheet-approve-selected"
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {t('longTail.time.TimesheetPage.approveSelected')}
          </button>
          <button
            type="button"
            onClick={() => void bulkApprove(false)}
            disabled={!!tooManySelected}
            title={tooManySelected}
            data-testid="timesheet-unapprove-selected"
            className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
          >
            {t('longTail.time.TimesheetPage.unapprove')}
          </button>
        </div>
      )}

      {/* Loading / error states */}
      {loading && !sheet && (
        <div data-testid="timesheet-loading" className="py-8 text-center text-sm text-muted-foreground">
          {t('common:states.loading')}
        </div>
      )}
      {!loading && !sheet && denied && <AccessDenied testId="timesheet-denied" />}
      {!loading && !sheet && loadError && (
        <div data-testid="timesheet-error" role="alert" className="flex flex-col items-center gap-2 py-8 text-sm">
          <span className="text-destructive">{t('longTail.time.TimesheetPage.errors.loadTimesheetFailed')}</span>
          <button
            type="button"
            onClick={() => void loadSheet(week, tech)}
            data-testid="timesheet-retry"
            className="rounded-md border px-3 py-1.5 hover:bg-muted"
          >
            {t('common:actions.retry')}
          </button>
        </div>
      )}
      {sheet && loadError && (
        <div data-testid="timesheet-refresh-error" role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-destructive">{t('longTail.time.TimesheetPage.errors.refreshTimesheetFailed')}</span>
          <button
            type="button"
            onClick={() => void loadSheet(week, tech)}
            data-testid="timesheet-retry"
            className="rounded-md border px-2.5 py-1 hover:bg-muted"
          >
            {t('common:actions.retry')}
          </button>
        </div>
      )}

      {sheet && linkedEntry && focusedLink.current !== linkedEntry && !sheet.days.some((d) => d.entries.some((e) => e.id === linkedEntry)) && (
        <p role="status" className="text-sm text-muted-foreground" data-testid="timesheet-link-missing">
          {t('longTail.time.TimesheetPage.linkMissing')}
        </p>
      )}

      {/* Days */}
      {sheet && (
        <div className="flex flex-col gap-3">
          <div className="px-4 text-sm font-medium" data-testid="timesheet-header-work-type">
            {t('tickets:timesheet.workTypeColumn')}
          </div>
          {weekApprovable.length > 0 && (
            <div className="px-4">
              <SelectAll ids={weekApprovable} selected={selected} onChange={selectAll} label={t('longTail.time.TimesheetPage.selectWeek')} visibleLabel testId="timesheet-select-week" />
            </div>
          )}
          {sheet.days.map((day) => (
            <section
              key={day.date}
              id={`timesheet-day-${day.date}`}
              tabIndex={-1}
              data-just-logged={loggedDay === day.date || undefined}
              data-testid={`timesheet-day-${day.date}`}
              className={`rounded-lg border focus:outline-none ${loggedDay === day.date ? 'ring-2 ring-ring' : ''}`}
            >
              <div className="flex items-center justify-between border-b bg-muted/30 px-4 py-2">
                <span className="flex items-center gap-2 text-sm font-medium">
                  {approvable(day).length > 0 && (
                    <SelectAll ids={approvable(day)} selected={selected} onChange={selectAll} label={t('longTail.time.TimesheetPage.selectDay', { day: dayLabel(day.date) })} testId={`timesheet-select-day-${day.date}`} />
                  )}
                  {dayLabel(day.date)}
                </span>
                <span className="text-sm text-muted-foreground">
                  {day.totalMinutes > 0 ? (
                    <>
                      {formatMinutes(day.totalMinutes)}
                      {day.billableMinutes > 0 && t('longTail.time.TimesheetPage.billableDuration', { duration: formatMinutes(day.billableMinutes) })}
                    </>
                  ) : '—'}
                </span>
              </div>

              {day.entries.length === 0 ? (
                <div className="px-4 py-3 text-sm text-muted-foreground">{t('longTail.time.TimesheetPage.noEntries')}</div>
              ) : (
                <div className="divide-y">
                  {day.entries.map((entry) => (
                    <div
                      key={entry.id}
                      id={`timesheet-entry-${entry.id}`}
                      data-focus-row={entry.id}
                      tabIndex={-1}
                      data-linked={linkedEntry === entry.id || undefined}
                      data-testid={`timesheet-entry-${entry.id}`}
                      className={`flex flex-wrap items-start gap-3 px-4 py-3 focus:outline-none ${linkedEntry === entry.id ? 'ring-2 ring-inset ring-ring' : ''}`}
                    >
                      {editingId === entry.id ? (
                        // Inline edit form
                        <div className="flex flex-1 flex-wrap items-center gap-2">
                          {/* Off while saving: the answer closes the form, and with it anything typed since. */}
                          <fieldset disabled={saving} className="contents">
                          <input
                            type="text"
                            value={editForm.description}
                            onChange={(e) => setEditForm((f) => ({ ...f, description: e.target.value }))}
                            data-testid={`timesheet-edit-description-${entry.id}`}
                            placeholder={t('common:labels.description')}
                            className="min-w-0 flex-1 rounded-md border bg-background px-2 py-1 text-sm"
                          />
                          <p className="mt-1 w-full text-xs text-muted-foreground" data-testid="time-entry-note-invoice-cue">
                            {t('longTail.time.TimesheetPage.noteInvoiceCue')}
                          </p>
                          {timesEdit?.entryId === entry.id && (
                            <EntryTimesFields edit={timesEdit} onEdit={(change) => setTimesEdit((cur) => cur && change(cur))} />
                          )}
                          <div className="w-full sm:w-40">
                            <WorkTypeSelect
                              value={editForm.workTypeId}
                              onChange={(workTypeId) => setEditForm((form) => ({ ...form, workTypeId }))}
                              fallbackOption={entry.workType}
                              disabled={entry.billingStatus === 'billed'}
                              testId="timesheet-edit-work-type"
                            />
                          </div>
                          <BillingOutcome stamp={entry} overrides={canManageBilling ? { ...(editForm.isBillable !== entry.isBillable ? { isBillable: editForm.isBillable } : {}), ...(editForm.hourlyRate !== (entry.hourlyRate ?? '') ? { hourlyRate: editForm.hourlyRate === '' ? null : editForm.hourlyRate } : {}) } : undefined} pending={!entry.billingOverridden && editForm.workTypeId !== (entry.workTypeId ?? null)} testId={`timesheet-edit-outcome-${entry.id}`} />
                          <label className="flex items-center gap-1 text-sm">
                            <input
                              type="checkbox"
                              checked={editForm.isBillable}
                              disabled={entry.billingStatus === 'billed' || !canManageBilling}
                              onChange={(e) => setEditForm((f) => ({ ...f, isBillable: e.target.checked }))}
                              data-testid={`timesheet-edit-billable-${entry.id}`}
                            />
                            {t('longTail.time.TimesheetPage.billable')}
                          </label>
                          <input
                            type="number"
                            value={editForm.hourlyRate}
                            readOnly={!canManageBilling}
                            disabled={entry.billingStatus === 'billed'}
                            onChange={(e) => setEditForm((f) => ({ ...f, hourlyRate: e.target.value }))}
                            aria-label={t('longTail.time.TimesheetPage.rate')}
                            placeholder={t('longTail.time.TimesheetPage.rate')}
                            className="w-24 rounded-md border bg-background px-2 py-1 text-sm"
                            data-testid={`timesheet-edit-rate-${entry.id}`}
                          />
                          </fieldset>
                          {/* No blur on press: a message that appears then would move the buttons from under the pointer. */}
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => void saveEdit(entry)}
                            disabled={saving}
                            data-testid={`timesheet-edit-save-${entry.id}`}
                            className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                          >
                            {t('common:actions.save')}
                          </button>
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => setEditingId(null)}
                            data-testid={`timesheet-edit-cancel-${entry.id}`}
                            className="rounded-md border px-2.5 py-1.5 text-xs hover:bg-muted"
                          >
                            {t('common:actions.cancel')}
                          </button>
                        </div>
                      ) : (
                        // Normal row
                        <>
                          <span className="w-32 shrink-0 break-words text-sm text-muted-foreground" data-testid={`timesheet-work-type-${entry.id}`}>
                            {entry.workType?.name ?? t('tickets:workType.none')}
                          </span>
                          <input
                            type="checkbox"
                            checked={selected.has(entry.id)}
                            onChange={() => toggleSelect(entry.id)}
                            disabled={!entry.endedAt}
                            title={entry.endedAt ? undefined : t('longTail.time.TimesheetPage.selectRunning')}
                            data-testid={`timesheet-select-${entry.id}`}
                            aria-label={t('longTail.time.TimesheetPage.selectEntry', { entry: entryName(entry) })}
                            className="mt-0.5"
                          />
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              {entry.ticketId && (
                                <EntityLink kind="ticket" id={entry.ticketId} name={[entry.ticketNumber, entry.ticketSubject].filter(Boolean).join(' ')} className="text-sm font-medium" />
                              )}
                              {entry.orgId && entry.orgName && (
                                <EntityLink kind="org" id={entry.orgId} name={entry.orgName} tone="muted" className="text-xs" />
                              )}
                              {entry.description ? (
                                <span className="text-sm">{entry.description}</span>
                              ) : (
                                <span className="text-sm text-muted-foreground">{t('longTail.time.TimesheetPage.noDescription')}</span>
                              )}
                              {sourceBadgeLabelKey(entry.source) && (
                                <span
                                  data-testid={`time-entry-source-${entry.id}`}
                                  className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                                >
                                  {t(/* i18n-dynamic */ sourceBadgeLabelKey(entry.source)!)}
                                </span>
                              )}
                              {entry.isApproved && (
                                <span
                                  data-testid={`timesheet-approved-${entry.id}`}
                                  className="rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-700"
                                >
                                  {t('longTail.time.TimesheetPage.approved')}
                                </span>
                              )}
                              {isAwaitingApproval(entry) && <AwaitingApprovalChip entryId={entry.id} />}
                              {!entry.isBillable && (
                                <span className="text-xs text-muted-foreground">{t('longTail.time.TimesheetPage.nonBillable')}</span>
                              )}
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <BillingOutcome stamp={entry} testId={`timesheet-outcome-${entry.id}`} />
                            <span className="text-right text-sm tabular-nums text-muted-foreground">
                              {entry.endedAt ? formatMinutes(entry.durationMinutes) : t('longTail.time.TimesheetPage.running')}
                              {entry.endedAt && billedVsWorked(t, entry.durationMinutes, entry.billableMinutes) && (
                                <span className="block text-xs" data-testid={`timesheet-billed-vs-worked-${entry.id}`}>
                                  {billedVsWorked(t, entry.durationMinutes, entry.billableMinutes)}
                                </span>
                              )}
                              {laborBreakdown(t, entry) && (
                                <span className="block text-xs" data-testid={`timesheet-labor-${entry.id}`}>
                                  {laborBreakdown(t, entry)}
                                </span>
                              )}
                            </span>
                            {/* No separate rate figure (#9957): the outcome above already reads
                                "€100.00/h" in the stamped currency and the labour line repeats it
                                in "h × rate = amount"; a bare rate after the amount read as money. */}
                            <button
                              type="button"
                              onClick={() => startEdit(entry)}
                              disabled={entry.isApproved && !canApprove}
                              title={entry.isApproved && !canApprove ? t('longTail.time.TimesheetPage.friendly.approvedImmutable') : undefined}
                              data-focus-first=""
                              data-testid={`timesheet-edit-${entry.id}`}
                              aria-label={t('longTail.time.TimesheetPage.editEntry', { entry: entryName(entry) })}
                              className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
                            >
                              {t('common:actions.edit')}
                            </button>
                            {isAwaitingApproval(entry) && (
                              <WriteOffHeldButton entryId={entry.id} onDone={() => void loadSheet(week, tech)} />
                            )}
                            {canWriteTime && entry.billingStatus !== 'billed' && (
                              <button
                                type="button"
                                onClick={() => setPendingDelete(entry)}
                                data-testid={`timesheet-delete-${entry.id}`}
                                aria-label={t('longTail.time.TimesheetPage.deleteEntry', { entry: entryName(entry) })}
                                className="rounded-md border px-2 py-1 text-xs text-destructive hover:bg-destructive/10"
                              >
                                {t('common:actions.delete')}
                              </button>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          ))}
        </div>
      )}

      {/* Footer totals */}
      {sheet && (
        <div
          data-testid="timesheet-total"
          className="flex flex-col gap-1 rounded-lg border bg-muted/30 px-4 py-3 text-sm font-medium"
        >
          <div className="flex items-center gap-4">
            <span>{t('longTail.time.TimesheetPage.total', { duration: formatMinutes(sheet.totals.totalMinutes) })}</span>
            {sheet.totals.billableMinutes > 0 && (
              <span className="text-muted-foreground">{t('longTail.time.TimesheetPage.billableTotal', { duration: formatMinutes(sheet.totals.billableMinutes) })}</span>
            )}
            {(sheet.totals.billableAmounts?.length ?? 0) > 0 && (
              <span className="flex flex-wrap gap-1" data-testid="timesheet-billable-amounts">
                {sheet.totals.billableAmounts.map((a) => (
                  <span
                    key={a.currencyCode}
                    className="rounded-full border bg-background px-2 py-0.5 text-xs tabular-nums"
                    data-testid={`timesheet-billable-amount-${a.currencyCode}`}
                  >
                    {formatMoney(a.amount, a.currencyCode)}
                  </span>
                ))}
              </span>
            )}
          </div>
          {/* #9561: each chip is a sum of per-entry figures billed at 2-decimal
              hours × rate (by design) — say so where the money is. */}
          {(sheet.totals.billableAmounts?.length ?? 0) > 0 && (
            <span className="text-xs font-normal text-muted-foreground" data-testid="timesheet-labor-rule">
              {t('tickets:ticketTimeBilling.laborRule')}
            </span>
          )}
          {/* Reporting-only companion to the chips above; hides itself whenever
              a leg is missing or stale (multi-currency spec §8). */}
          <ApproximateMoneyLine
            byCurrency={(sheet.totals.billableAmounts ?? []).map((a) => ({ code: a.currencyCode, amount: a.amount }))}
            date={reportingDateForWeek(sheet.weekStart)}
            testId="timesheet-total-approx"
          />
        </div>
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        onClose={() => { if (!deletingShown) setPendingDelete(null); }}
        onConfirm={() => void confirmDelete()}
        title={t('longTail.time.TimesheetPage.deleteConfirmTitle')}
        message={pendingDelete
          ? (pendingDelete.ticketNumber
            ? t('longTail.time.TimesheetPage.deleteConfirmMessage', {
                duration: pendingDelete.endedAt == null
                  ? t('tickets:ticketTimeBilling.running')
                  : formatMinutes(pendingDelete.durationMinutes),
                ticket: pendingDelete.ticketNumber,
              })
            : t('longTail.time.TimesheetPage.deleteConfirmMessageNoTicket', {
                duration: pendingDelete.endedAt == null
                  ? t('tickets:ticketTimeBilling.running')
                  : formatMinutes(pendingDelete.durationMinutes),
              }))
          : ''}
        confirmLabel={t('common:actions.delete')}
        variant="destructive"
        isLoading={deletingShown}
        confirmTestId="timesheet-delete-confirm"
        dialogTestId="timesheet-delete-dialog"
      />
    </div>
  );
}
