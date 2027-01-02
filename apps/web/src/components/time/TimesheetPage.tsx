import { usePermissions } from '../../lib/permissions';
import BillingOutcome, { type BillingOutcomeStamp } from './BillingOutcome';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { sourceBadgeLabelKey } from './timeEntrySource';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { runAction, ActionError, handleActionError } from '../../lib/runAction';
import TicketChoice, { type ChosenTicket } from '../tickets/TicketChoice';
import { showToast } from '../shared/Toast';
import AccessDenied from '../shared/AccessDenied';
import ReadFailed from '../shared/ReadFailed';
import type { ListRowSelection } from '../shared/list/parts';
import { listRowSelection } from '../shared/list/rowSelection';
import { SelectPageBox, SelectRowBox } from '../shared/list/SelectBoxes';
import { useListFocus } from '../shared/list/useListFocus';
import { useListSelection } from '../shared/list/useListSelection';
import { CHIP_TONE } from '../shared/chipTones';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromThrown } from '../shared/states/loadError';
import { readBody } from '../shared/states/useRead';
import { PageHeader } from '../shared/PageHeader';
import TicketQuickTimeEntry, { type LoggedTime } from '../tickets/TicketQuickTimeEntry';
import { scrollWithinNearest } from '../../lib/scrollWithin';
import { localDayOf, timesheetDayOf, timesheetWeekOf } from './timeEntryDay';
import EntryTimesFields, { openTimesEdit, planOf, type TimesEdit } from './EntryTimesFields';
import { refusedField } from './entryTimes';
import { formatNumber } from '../../lib/i18n/format';
import { formatMinutes } from '../../lib/timeFormat';
import { formatMoney } from '../billing/shared/format';
import { ApproximateMoneyLine } from '../billing/shared/ApproximateMoneyLine';
import { onTimerChanged, deleteTimeEntryAction, refreshRunningTimer, withApprovalHold } from '../../lib/timerActions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EntityLink } from '../shared/EntityLink';
import { useOpensRecords } from '@/hooks/useOpensRecords';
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
import { laborBreakdown } from './laborBreakdown';
import UnapprovedEntries from './UnapprovedEntries';
import { BillingByHandMark, FRIENDLY, MAX_APPROVE, billedVsWorked, entryName, isSameEntry, useApproveEntries, useTechnicians, type TsEntry } from './timesheetShared';
import { CalendarDays, ClipboardCheck } from 'lucide-react';
import { OverflowTabs } from '../shared/OverflowTabs';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import { usePageHistory } from '../../lib/usePageHistory';
import { UnsavedFormsContext, useUnsavedForms } from '../settings/unsavedForms';
import { useDiscardGuard } from '../settings/useDiscardGuard';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The answer to an edit. `approvalReset`: the entry was approved, and no longer is. */
type SavedEntry = Partial<TsEntry> & { approvalReset?: true; approvalHold?: unknown };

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

const entryId = (entry: TsEntry) => entry.id;
type RowTicks = ListRowSelection<TsEntry>;

const ticketOf = (entry: TsEntry): ChosenTicket | null => (entry.ticketId
  ? { id: entry.ticketId, internalNumber: entry.ticketNumber, subject: entry.ticketSubject ?? '', orgName: entry.orgName }
  : null);

interface EditForm {
  /** Null: none chosen, and the time stays where it is. */
  ticket: ChosenTicket | null;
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
const weekName = (week: string, locale?: string, daysOn = 0) => formatDate(daysOn ? new Date(Date.parse(`${week}T00:00:00Z`) + daysOn * 86_400_000) : `${week}T00:00:00Z`, { ...(locale ? { locale } : {}), timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });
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
  // The choices of the other view stay in the address; a named entry does not.
  replaceUrl(writeHashKeys(window.location.hash, { week: [week], tech: tech ? [tech] : null, entry: null }, []));
}

// ---------------------------------------------------------------------------
// Friendly error codes
// ---------------------------------------------------------------------------

// The chosen ticket, not the entry, is what these 404s do not find.
const TICKET_GONE = new Set(['TICKET_NOT_FOUND', 'TICKET_ORG_DENIED']);
const EDIT_FRIENDLY: Record<string, string> = {
  ...FRIENDLY,
  CURRENCY_MISMATCH: 'friendly.ticketCurrency',
  TICKET_MERGED: 'friendly.ticketMerged',
  WORK_TYPE_NOT_FOUND: 'friendly.workTypeArchived',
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

/** Whether the times of an open form were changed, also to something that cannot be saved. */
const timesTyped = (edit: TimesEdit): boolean => {
  const { problem, changed } = planOf(edit);
  return problem != null || Object.keys(changed ?? {}).length > 0;
};

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

type TimesheetView = 'week' | 'unapproved';
/** Names one week of one technician. */
const viewKeyOf = (week: string, tech: string | null) => `${week}|${tech ?? ''}`;

const viewFromHash = (hash: string): TimesheetView =>
  parseHashGrammar(hash, []).params.view?.[0] === 'unapproved' ? 'unapproved' : 'week';

/** Closes the entry being changed, and with `closesLog` (the default) Log time too. */
type LeaveEntry = (change: () => void, closesLog?: boolean) => void;

/** The frame: the views of the timesheet, one of which is on screen. */
export default function TimesheetPage() {
  const { t } = useTranslation('common');
  const [view] = useHashState<TimesheetView>('week', viewFromHash);
  usePageHistory();
  const focusRoot = useRef<HTMLDivElement>(null);
  useListFocus(focusRoot, t('longTail.time.TimesheetPage.title'));

  // The week and the technician stay in the address, so going back shows them again.
  const show = (next: string) => {
    window.location.hash = writeHashKeys(window.location.hash, { view: next === 'unapproved' ? [next] : null, entry: null, page: null }, []);
  };

  return (
    <div ref={focusRoot} className="flex flex-col gap-4" data-testid="timesheet-page">
      <PageHeader title={t('longTail.time.TimesheetPage.title')} testId="timesheet-header" />
      <OverflowTabs
        tabs={[
          { id: 'week', label: t('longTail.time.TimesheetPage.views.week'), icon: <CalendarDays className="h-4 w-4" /> },
          { id: 'unapproved', label: t('longTail.time.TimesheetPage.views.unapproved'), icon: <ClipboardCheck className="h-4 w-4" /> },
        ]}
        activeTab={view}
        onTabChange={show}
        testIdPrefix="timesheet-view-"
        ariaLabel={t('longTail.time.TimesheetPage.views.label')}
        alwaysScroll
      />
      {/* The week stays while the other view is shown: what is being typed in it is not lost. */}
      <WeekTimesheet active={view === 'week'} />
      {view === 'unapproved' && <UnapprovedEntries />}
    </div>
  );
}

/** One week of one technician. Out of sight (`active` false) it reads nothing and leaves the address alone. */
function WeekTimesheet({ active }: { active: boolean }) {
  const { t, i18n } = useTranslation('common');
  const { can } = usePermissions();
  const opens = useOpensRecords();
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
  const sheetRef = useRef(sheet);
  sheetRef.current = sheet;
  const { users, usersFailed, loadUsers } = useTechnicians();
  const [adminDenied, setAdminDenied] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<EditForm>({ ticket: null, workTypeId: null, description: '', isBillable: true, hourlyRate: '' });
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
  const me = useAuthStore((s) => s.user);
  const myId = me?.id;
  const isMine = useCallback((who: string | null) => who === null || who === myId, [myId]);
  const canLogTime = canWriteTime && isMine(tech);
  // A person corrects the times of their own finished entries, until those are
  // approved or invoiced.
  const canEditTimes = useCallback(
    (entry: TsEntry): entry is TsEntry & { endedAt: string } =>
      canLogTime && !!entry.endedAt && !entry.isApproved && entry.billingStatus !== 'billed',
    [canLogTime],
  );
  // To another ticket: as above, and also a timer that runs and, for an approver,
  // the time of somebody else. Who may change which entry, the server decides.
  const canEditTicket = (entry: TsEntry) => canWriteTime && can('tickets', 'read') && !entry.isApproved && entry.billingStatus !== 'billed';
  const [logOpen, setLogOpen] = useState(false);
  // Whether something is typed in the Log time form.
  const [logTyped, setLogTyped] = useState(false);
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
  const viewKey = viewKeyOf(week, tech);
  const [shownView, setShownView] = useState(viewKey);
  if (shownView !== viewKey) {
    setShownView(viewKey);
    setSheet(null);
    setEditingId(null);
    setPendingDelete(null);
    setLoading(true);
    setLoadError(false);
    setDenied(false);
  }
  // Leaving the view was asked about, so what is typed in Log time goes with it.
  // Only a move to the day of its own entry (`showEntryDay`) keeps the form.
  const [logView, setLogView] = useState(viewKey);
  if (logView !== viewKey) {
    setLogView(viewKey);
    if (logTyped) setLogOpen(false);
  }
  const selection = useListSelection<TsEntry>({
    getRowId: entryId,
    isSelectable: (entry) => !!entry.endedAt || { reason: t('longTail.time.TimesheetPage.selectRunning') },
    resetKey: viewKey,
  });
  // For requests that settle later.
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const friendly = useCallback((code: string): string | undefined => {
    if (code === 'TICKET_WRONG_PARTNER') return t('tickets:timerActions.ticketWrongPartner');
    if (TICKET_GONE.has(code)) return t('tickets:timerActions.ticketNotFound');
    const key = EDIT_FRIENDLY[code];
    return key ? t(/* i18n-dynamic */ `longTail.time.TimesheetPage.${key}`) : undefined;
  }, [t]);
  const deleteFriendly = useCallback((code: string): string | undefined => {
    const key = DELETE_FRIENDLY[code];
    return key ? t(/* i18n-dynamic */ `longTail.time.TimesheetPage.${key}`) : undefined;
  }, [t]);

  // On screen: not on another view of the page, nor on another page. Its effect
  // stands before the one that loads.
  const onPage = useRef(true);
  useEffect(() => { onPage.current = active; return () => { onPage.current = false; }; }, [active]);

  // Load timesheet when week or tech changes, and when the week is shown again.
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
    const isShown = () => onPage.current && viewRef.current.week === loadWeek && viewRef.current.tech === loadTech;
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
          selectionRef.current.clear();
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
      // Nor does one on an entry that now says something else than when it was ticked.
      const before = new Map(sheetRef.current?.days.flatMap((d) => d.entries).map((e) => [e.id, e]));
      const same = new Set(keepTicks ? body.data.days.flatMap((d) => d.entries).filter((e) => {
        const was = before.get(e.id);
        return was !== undefined && isSameEntry(was, e);
      }).map((e) => e.id) : []);
      const ticks = selectionRef.current.snapshot();
      if (ticks.mode === 'ids') {
        selectionRef.current.settle({ rowIds: ticks.rows.map(({ row }) => row.id).filter((id) => !same.has(id)) });
      }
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
    if (active) void loadSheet(week, tech, true);
  }, [week, tech, active, loadSheet]);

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

  // Whether an entry on screen is being changed.
  const editDirtyRef = useRef(false);
  const logTypedRef = useRef(false);
  // The entry whose change is being sent.
  const savingEdit = useRef<string | null>(null);
  // The latest `leaveEntry` (below): an answer calls it long after its render.
  const leaveEntryRef = useRef<LeaveEntry>((change) => change());

  // Show the week and day an entry stands on. Not when the person has moved on
  // to somebody else's sheet meanwhile.
  // Not when the person has left the page either: the hash is another page's.
  // `saved` false: no answer came, so the day is shown but not marked.
  const showEntryDay = useCallback((logged: LoggedTime, saved: boolean) => {
    const now = viewRef.current;
    if (!onPage.current || !isMine(now.tech)) return;
    const day = timesheetDayOf(logged.startedAt);
    const entryWeek = timesheetWeekOf(day);
    const show = () => {
      setLoggedDay(saved ? day : null);
      dayToShow.current = day;
    };
    if (entryWeek === now.week) {
      show();
      void loadSheet(now.week, now.tech);
    } else {
      // Not away from an entry that is being changed: the message says where to
      // look. While that change is being sent, the move waits for its answer.
      if (editDirtyRef.current && savingEdit.current !== editingRef.current) return;
      const go = () => {
        show();
        setWeek(entryWeek);
        setLogView(viewKeyOf(entryWeek, now.tech));
        writeHash(entryWeek, now.tech);
      };
      // What was just saved is still "typed" until the next render: no question.
      if (editDirtyRef.current) leaveEntryRef.current(go, false); else go();
    }
  }, [isMine, loadSheet]);

  // The sheet stays with an entry that is being changed: say where the new one is.
  const loggedElsewhere = ({ startedAt }: LoggedTime): string | undefined => {
    const day = timesheetDayOf(startedAt);
    const entryWeek = timesheetWeekOf(day);
    if (!editDirtyRef.current || entryWeek === viewRef.current.week) return undefined;
    return t('longTail.time.TimesheetPage.toasts.timeLoggedIn', { day: dayLabel(day), week: weekName(entryWeek) });
  };

  // Navigation helpers
  const leaveLoggedDay = () => { setLoggedDay(null); dayToShow.current = null; setLinkedEntry(null); };
  const goToWeek = (newWeek: string) => {
    const go = () => {
      leaveLoggedDay();
      setWeek(newWeek);
      writeHash(newWeek, tech);
    };
    // The week on screen closes no form.
    if (newWeek === week) go(); else leaveEntryRef.current(go);
  };
  const goToPrevWeek = () => goToWeek(shiftWeek(week, -1));
  const goToNextWeek = () => goToWeek(shiftWeek(week, 1));
  // mondayUtc(new Date()) buckets by UTC — late-Sunday users west of UTC may land on "next" week; matches the API's UTC day-bucketing.
  const goToThisWeek = () => goToWeek(mondayUtc(new Date()));

  const handleTechChange = (userId: string) => leaveEntryRef.current(() => {
    leaveLoggedDay();
    setLogOpen(false);
    const newTech = userId || null;
    setTech(newTech);
    setAdminDenied(false);
    writeHash(week, newTech);
  });

  // What Select all covers: finished, not approved yet, and ticked by a box on
  // the page (a row being edited shows none).
  const approvable = (day: TsDay) => canApprove
    ? day.entries.filter((e) => e.endedAt && !e.isApproved && e.id !== editingId)
    : [];
  const weekApprovable = sheet?.days.flatMap(approvable) ?? [];
  const entries = sheet?.days.flatMap((d) => d.entries) ?? [];
  // The number on a button, its limit and its request speak of the same entries.
  const chosen = canApprove ? entries.filter((e) => e.endedAt && selection.isSelected(e.id)) : [];
  const bulkActions = [true, false].map((approve) => {
    const targets = chosen.filter((e) => e.isApproved !== approve);
    return { approve, targets, tooMany: targets.length > MAX_APPROVE ? t('longTail.time.TimesheetPage.tooManySelected', { max: MAX_APPROVE }) : undefined };
  }).filter(({ targets }) => targets.length > 0);
  const ticksOf = (rows: TsEntry[]) => listRowSelection(selection, { rows, getRowId: entryId, rowLabel: (e) => entryName(t, e) });
  // A range passes over entries the other action is for: what is approved
  // already is not approved again with its neighbours.
  const [openTicks, approvedTicks] = [false, true].map((approved) =>
    ticksOf(entries.filter((e) => e.isApproved === approved && e.id !== editingId))) as [RowTicks, RowTicks];

  const approveEntries = useApproveEntries();
  const bulkApprove = async (targets: TsEntry[], approve: boolean) => {
    const ids = targets.map(entryId);
    const outcome = await approveEntries(targets, approve);
    // Only the submitted ids: by now the ticks may belong to another view.
    if (outcome === 'done') selectionRef.current.settle({ rowIds: ids });
    if (outcome === 'done' || outcome === 'notKnown') void loadSheet(week, tech, true);
  };

  // Inline edit
  const editSession = useRef(0);
  // As the form was opened: only what differs from it is somebody's work.
  const openedForm = useRef(editForm);
  const ticketChosen = () => editForm.ticket !== null && editForm.ticket.id !== openedForm.current.ticket?.id;
  /** Another ticket brings its own billing, unless somebody set the entry's by hand. */
  const ticketRecalculates = (entry: TsEntry) => !entry.billingOverridden && ticketChosen();
  const editDirty = editingId !== null && (JSON.stringify(editForm) !== JSON.stringify(openedForm.current)
    || (timesEdit?.entryId === editingId && timesTyped(timesEdit)));
  editDirtyRef.current = editDirty;
  logTypedRef.current = logTyped;
  // Another week or technician closes the form, whether a control or the
  // address (Open in week, Back) asks for it: asked first.
  const { register: registerForm, leaveView, leaveViewDialog } = useUnsavedForms({
    view: viewKey,
    viewOf: (hash) => {
      const next = parseHash(hash);
      return viewKeyOf(next.week, next.tech ?? tech);
    },
  });
  useEffect(() => { registerForm('entry', editDirty); }, [registerForm, editDirty]);
  // Log time is the only form below that signs on itself.
  const registerLog = useCallback((id: string, dirty: boolean) => { registerForm(id, dirty); setLogTyped(dirty); }, [registerForm]);
  // Closing it loses nothing of an entry that is being changed, so it asks for itself only.
  const { requestClose: closeLog, discardDialog: closeLogDialog } = useDiscardGuard({ dirty: logTyped, closesOnHash: false, onClose: () => setLogOpen(false) });
  const [saving, setSaving] = useState(false);
  // What the person asked for while the form's own change was being sent. That
  // change is not lost, so nothing is asked; but it may be refused, so the form
  // stays until the answer is there.
  // `closesLog`: text typed in Log time since then is asked about before the move.
  const afterSave = useRef<{ week: string; tech: string | null; change: () => void; closesLog: boolean } | null>(null);
  const [moveWaiting, setMoveWaiting] = useState(false);
  // Going anywhere else is a later wish: coming back does not bring the move back.
  useEffect(() => () => {
    afterSave.current = null;
    setMoveWaiting(false);
  }, [active, viewKey]);
  const leaveEntry: LeaveEntry = (change, closesLog = true) => {
    const losesLog = closesLog && logTyped;
    if (!editDirty || savingEdit.current === null || savingEdit.current !== editingId) {
      if (editDirty || losesLog) leaveView(change); else change();
      return;
    }
    const waitForAnswer = () => {
      if (savingEdit.current !== null) {
        afterSave.current = { week, tech, change, closesLog: closesLog && !losesLog };
        setMoveWaiting(true);
      } else if (!editDirtyRef.current) {
        change();
      }
      // Refused while the question stood: the entry keeps its text.
    };
    if (losesLog) leaveView(waitForAnswer); else waitForAnswer();
  };
  leaveEntryRef.current = leaveEntry;
  const startEdit = useCallback((entry: TsEntry) => {
    // Its box goes while it is edited; a tick nobody sees must not be approved.
    selectionRef.current.untickRows([entry]);
    setEditingId(entry.id);
    const form: EditForm = {
      ticket: ticketOf(entry),
      workTypeId: entry.workTypeId ?? null,
      description: entry.description ?? '',
      isBillable: entry.isBillable,
      hourlyRate: entry.hourlyRate ?? '',
    };
    openedForm.current = form;
    setEditForm(form);
    setTimesEdit(canEditTimes(entry) ? openTimesEdit(entry.id, entry) : null);
    editSession.current += 1;
  }, [canEditTimes]);

  // The entry whose form is on screen NOW, and which opening of it: read when a
  // save settles.
  const editingRef = useRef<string | null>(null);
  editingRef.current = editingId;

  const saveEdit = useCallback(async (entry: TsEntry) => {
    if (savingEdit.current !== null) return;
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
    // Chosen here, not merely other than the entry's now: somebody may have moved it meanwhile.
    const movedTo = editForm.ticket && editForm.ticket.id !== openedForm.current.ticket?.id ? editForm.ticket : null;
    if (movedTo && (entry.isApproved || entry.billingStatus === 'billed')) {
      // Approved or invoiced since the form was opened: the choice is not dropped in silence.
      showToast({ type: 'error', message: entry.isApproved ? t('longTail.time.TimesheetPage.friendly.approvedImmutable') : t('longTail.time.TimesheetPage.friendly.entryBilledEdit') });
      return;
    }
    const newDay = newTimes.startedAt ? timesheetDayOf(newTimes.startedAt) : null;
    const newWeek = newDay ? timesheetWeekOf(newDay) : week;
    // The person may have gone to the entry's new week meanwhile.
    const readAgain = () => void loadSheet(viewRef.current.week === newWeek ? newWeek : week, tech, true);
    const session = editSession.current;
    savingEdit.current = entry.id;
    let isSaved = false;
    setSaving(true);
    const outcome = watchOutcome();
    // Billed rows (#3776 review #5): the API rejects the PATCH when a locked
    // field is present at all, not just when it changed — send only the
    // description. The locked inputs are disabled in the form for the same reason.
    const body = entry.billingStatus === 'billed'
      ? { description: editForm.description || null, ...newTimes }
      : {
          description: editForm.description || null,
          ...(movedTo ? { ticketId: movedTo.id } : {}),
          // Without it the new ticket would bring its own in place of the one shown.
          ...(editForm.workTypeId !== (entry.workTypeId ?? null) || (movedTo && editForm.workTypeId) ? { workTypeId: editForm.workTypeId } : {}),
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
          const withApproval = (sentence: string) => withApprovalHold(approval ? `${sentence} ${approval}` : sentence, answer.data);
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
          return withApproval(approval ? `${updated}.` : updated);
        },
        friendly,
        parseSuccess: (data) => requireApiAnswer(data) as { data?: SavedEntry },
        suppressErrorToast: (status, code, answer) => {
          if (outcome.suppressErrorToast(status, code, answer)) return true;
          refusedInForm = saidInForm(status, answer);
          return refusedInForm;
        },
      });
      isSaved = true;
      // The header names the ticket of a running timer.
      if (movedTo && !entry.endedAt) refreshRunningTimer();
      setEditingId((cur) => (cur === entry.id ? null : cur));
      if (movedTo) {
        // As below: Edit must open with the ticket that was saved.
        const now = { ticketId: movedTo.id, ticketNumber: movedTo.internalNumber, ticketSubject: movedTo.subject, orgName: movedTo.orgName ?? null };
        setSheet((cur) => cur && { ...cur, days: cur.days.map((d) => ({ ...d, entries: d.entries.map((e) => (e.id === entry.id ? { ...e, ...now } : e)) })) });
      }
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
      if (err instanceof ActionError && err.status === 404 && !TICKET_GONE.has(err.code ?? '')) {
        setEditingId((cur) => (cur === entry.id ? null : cur));
        void loadSheet(week, tech, true);
      }
    } finally {
      savingEdit.current = null;
      setSaving(false);
      const asked = afterSave.current;
      afterSave.current = null;
      setMoveWaiting(false);
      // Not when the address or another page of the product was quicker.
      const now = viewRef.current;
      if (isSaved && asked && onPage.current && asked.week === now.week && asked.tech === now.tech) {
        // Another form may have been opened meanwhile, with text of its own.
        const isOtherForm = editingRef.current !== null && editingRef.current !== entry.id;
        if (isOtherForm || (asked.closesLog && logTypedRef.current)) leaveEntryRef.current(asked.change, asked.closesLog);
        else asked.change();
      }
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
      selectionRef.current.untickRows([entry]);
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
  // On paper there is no choice of a technician to read the name from. Without the list, an entry knows its person.
  const listed = users.length > 0 ? users.find((u) => u.id === (tech ?? myId)) : undefined;
  const sheetName = (isMine(tech) && (me?.name || me?.email)) || listed?.name || listed?.email
    || sheet?.days.flatMap((day) => day.entries).find((entry) => entry.userName)?.userName;

  return (
    <>
    {leaveViewDialog}
    {closeLogDialog}
    <div className={active ? 'flex flex-col gap-4' : 'hidden'} data-testid="timesheet-week">
      <p className="hidden text-lg font-semibold print:block" data-testid="timesheet-on-paper">
        {sheetName && <>{sheetName}<br /></>}
        {weekLabel} – {weekName(week, i18n.language, 6)}
      </p>
      <div className="flex flex-wrap items-center gap-2 print:hidden">
        <StateRegion label={t('longTail.time.TimesheetPage.selectTechnician')} className="max-w-full empty:hidden">
        {usersFailed && (
          <ReadFailed message={t('longTail.time.TimesheetPage.techniciansFailed')} onRetry={loadUsers} testId="timesheet-technicians-failed" retryTestId="timesheet-technicians-retry" />
        )}
        {users.length > 0 && (
          <select
            value={tech ?? ''}
            onChange={(e) => handleTechChange(e.target.value)}
            aria-label={t('longTail.time.TimesheetPage.selectTechnician')}
            data-testid="timesheet-tech-select"
            className="h-8 max-w-48 rounded-md border bg-background py-0 pl-2 pr-8 text-sm"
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
          <span role="status" className="px-1 text-sm text-muted-foreground empty:hidden" data-testid="timesheet-move-waiting">{moveWaiting ? t('common:states.saving') : ''}</span>
        </div>
        {canLogTime && (
          <button
            type="button"
            onClick={() => (logOpen ? closeLog() : setLogOpen(true))}
            aria-expanded={logOpen}
            data-testid="timesheet-log-time"
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            {t('tickets:ticketTimeBilling.logTime')}
          </button>
        )}
      </div>

      {canLogTime && logOpen && (
        <section className="w-full max-w-md rounded-lg border bg-card p-4 print:hidden" aria-label={t('tickets:ticketTimeBilling.logTime')} data-testid="timesheet-log-panel">
          <UnsavedFormsContext.Provider value={registerLog}>
            <TicketQuickTimeEntry
              chooseTicket
              testIdPrefix="timesheet-log"
              onLogged={(logged, stillOpen) => { if (stillOpen) setLogOpen(false); showEntryDay(logged, true); }}
              onNotKnown={(logged) => showEntryDay(logged, false)}
              savedMessage={loggedElsewhere}
            />
          </UnsavedFormsContext.Provider>
        </section>
      )}

      {/* Admin notice */}
      {adminDenied && (
        <div
          data-testid="timesheet-admin-notice"
          className={`rounded-md border px-4 py-2 text-sm ${CHIP_TONE.warning}`}
        >
          {t('longTail.time.TimesheetPage.adminNotice')}
        </div>
      )}

      {/* Bulk action bar */}
      <span role="status" className="sr-only">{selection.announcement}</span>
      {chosen.length > 0 && (
        <div
          data-testid="timesheet-bulk-bar"
          className="flex flex-wrap items-center gap-3 rounded-md border bg-background px-3 py-2 shadow-xs"
        >
          <span className="text-sm font-medium tabular-nums">{t('longTail.time.TimesheetPage.selectedCount', { count: chosen.length })}</span>
          {bulkActions.map(({ approve, targets, tooMany }) => (
            <button
              key={String(approve)}
              type="button"
              onClick={() => void bulkApprove(targets, approve)}
              disabled={!!tooMany}
              title={tooMany}
              data-testid={approve ? 'timesheet-approve-selected' : 'timesheet-unapprove-selected'}
              className={`rounded-md px-3 py-1.5 text-sm disabled:opacity-50 ${approve ? 'bg-primary font-medium text-primary-foreground hover:bg-primary/90' : 'border hover:bg-muted'}`}
            >
              {approve ? t('longTail.time.TimesheetPage.approveSelected') : t('longTail.time.TimesheetPage.unapprove')} ({formatNumber(targets.length)})
            </button>
          ))}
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
          {weekApprovable.length > 0 && (
            <div className="px-4">
              <SelectPageBox selection={ticksOf(weekApprovable)} label={t('longTail.time.TimesheetPage.selectWeek')} testId="timesheet-select-week" />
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
                    <SelectPageBox selection={ticksOf(approvable(day))} hideLabel label={t('longTail.time.TimesheetPage.selectDay', { day: dayLabel(day.date) })} testId={`timesheet-select-day-${day.date}`} />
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
                          {(canEditTicket(entry) || ticketChosen()) && (
                            <div className="w-full max-w-xl space-y-1">
                              <span id={`timesheet-edit-ticket-label-${entry.id}`} className="block text-xs text-muted-foreground">{t('tickets:ticketTimeBilling.chooseTicket')}</span>
                              <TicketChoice
                                value={editForm.ticket}
                                onChange={(ticket) => setEditForm((f) => ({ ...f, ticket }))}
                                testId="timesheet-edit-ticket"
                                labelId={`timesheet-edit-ticket-label-${entry.id}`}
                              />
                              {/* Always there, so that a screen reader hears what appears in it. */}
                              <div role="status" className="text-xs text-muted-foreground">
                                {entry.ticketId && !editForm.ticket && (
                                  <p data-testid="timesheet-edit-ticket-stays">
                                    {t('longTail.time.TimesheetPage.ticketStays', { ticket: entry.ticketNumber ?? entry.ticketSubject ?? '' })}
                                  </p>
                                )}
                                {ticketRecalculates(entry) && <p data-testid="timesheet-edit-ticket-recalculated">{t('longTail.time.TimesheetPage.ticketRecalculated')}</p>}
                              </div>
                            </div>
                          )}
                          {timesEdit?.entryId === entry.id && (
                            <EntryTimesFields edit={timesEdit} onEdit={(change) => setTimesEdit((cur) => cur && change(cur))} />
                          )}
                          {/* As wide as its longest name: a closed picker cuts what does not fit. */}
                          <div className="w-full sm:w-auto sm:min-w-40 sm:max-w-full">
                            <WorkTypeSelect
                              value={editForm.workTypeId}
                              onChange={(workTypeId) => setEditForm((form) => ({ ...form, workTypeId }))}
                              fallbackOption={entry.workType}
                              disabled={entry.billingStatus === 'billed'}
                              testId="timesheet-edit-work-type"
                            />
                          </div>
                          {!ticketRecalculates(entry) && <BillingOutcome stamp={entry} overrides={canManageBilling ? { ...(editForm.isBillable !== entry.isBillable ? { isBillable: editForm.isBillable } : {}), ...(editForm.hourlyRate !== (entry.hourlyRate ?? '') ? { hourlyRate: editForm.hourlyRate === '' ? null : editForm.hourlyRate } : {}) } : undefined} pending={!entry.billingOverridden && editForm.workTypeId !== (entry.workTypeId ?? null)} testId={`timesheet-edit-outcome-${entry.id}`} />}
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
                        // Normal row. Below `lg` the ticket, organization and note have a full line beside the
                        // tick, and the work type, marks, figures and actions follow on the next. From `lg` all
                        // stand side by side: the work type gives way first, and the figures go to a line of
                        // their own before the middle is narrower than its minimum.
                        <>
                          <span className="order-2 max-w-full self-center break-words text-sm text-muted-foreground lg:order-none lg:max-w-32 lg:shrink-0 lg:grow-[99] lg:basis-20 lg:self-auto" data-testid={`timesheet-work-type-${entry.id}`}>
                            {entry.workType ? t('tickets:timesheet.workTypeOf', { name: entry.workType.name }) : t('tickets:workType.none')}
                          </span>
                          {canApprove && <SelectRowBox row={entry} id={entry.id} selection={entry.isApproved ? approvedTicks : openTicks} testId={`timesheet-select-${entry.id}`} />}
                          <div className="contents lg:flex lg:min-w-48 lg:flex-1 lg:flex-wrap lg:items-center lg:gap-2">
                            <div className="order-1 flex min-w-0 flex-1 basis-[calc(100%-2.25rem)] flex-wrap items-center gap-2 lg:contents" data-testid={`timesheet-what-${entry.id}`}>
                              {entry.ticketId && (
                                <EntityLink kind="ticket" id={entry.ticketId} name={[entry.ticketNumber, entry.ticketSubject].filter(Boolean).join(' ')} className="text-sm font-medium" />
                              )}
                              {entry.orgId && entry.orgName && (
                                <EntityLink kind="org" id={opens.org ? entry.orgId : ''} name={entry.orgName} tone="muted" className="text-xs" />
                              )}
                              {entry.description ? (
                                <span className="min-w-0 break-words text-sm">{entry.description}</span>
                              ) : (
                                <span className="text-sm text-muted-foreground">{t('longTail.time.TimesheetPage.noDescription')}</span>
                              )}
                            </div>
                            {sourceBadgeLabelKey(entry.source) && (
                              <span
                                data-testid={`time-entry-source-${entry.id}`}
                                className={`order-2 self-center rounded-full border px-2 py-0.5 text-xs lg:order-none ${CHIP_TONE.neutral}`}
                              >
                                {t(/* i18n-dynamic */ sourceBadgeLabelKey(entry.source)!)}
                              </span>
                            )}
                            {entry.isApproved && (
                              <span
                                data-testid={`timesheet-approved-${entry.id}`}
                                className={`order-2 self-center rounded-full border px-2 py-0.5 text-xs font-medium lg:order-none ${CHIP_TONE.success}`}
                              >
                                {t('longTail.time.TimesheetPage.approved')}
                              </span>
                            )}
                            {isAwaitingApproval(entry) && <AwaitingApprovalChip entry={entry} className="order-2 self-center lg:order-none" />}
                            {!entry.isBillable && (
                              <span className="order-2 self-center text-xs text-muted-foreground lg:order-none">{t('longTail.time.TimesheetPage.nonBillable')}</span>
                            )}
                            <BillingByHandMark entry={entry} className="order-2 self-center lg:order-none" />
                          </div>
                          <div className="order-3 flex flex-wrap items-center gap-2 lg:order-none lg:ml-auto lg:justify-end">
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
                              onClick={() => leaveEntry(() => startEdit(entry), false)}
                              disabled={entry.isApproved && !canApprove}
                              title={entry.isApproved && !canApprove ? t('longTail.time.TimesheetPage.friendly.approvedImmutable') : undefined}
                              data-focus-first=""
                              data-testid={`timesheet-edit-${entry.id}`}
                              aria-label={t('longTail.time.TimesheetPage.editEntry', { entry: entryName(t, entry) })}
                              className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50 max-lg:min-h-9 max-lg:px-3"
                            >
                              {t('common:actions.edit')}
                            </button>
                            {isAwaitingApproval(entry) && (
                              <WriteOffHeldButton entry={entry} className="max-lg:min-h-9 max-lg:px-3" onDone={() => void loadSheet(week, tech)} />
                            )}
                            {canWriteTime && entry.billingStatus !== 'billed' && (
                              <button
                                type="button"
                                onClick={() => setPendingDelete(entry)}
                                data-testid={`timesheet-delete-${entry.id}`}
                                aria-label={t('longTail.time.TimesheetPage.deleteEntry', { entry: entryName(t, entry) })}
                                className="rounded-md border px-2 py-1 text-xs text-destructive hover:bg-destructive/10 max-lg:min-h-9 max-lg:px-3"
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
        open={active && pendingDelete !== null}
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
    </>
  );
}
