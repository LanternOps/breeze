// The provider actions of a finding: what the row menu, the bulk bar and the
// drawer offer, the question before it, and the one result after it.
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { FindingActionName, FindingKey, FindingRow } from '@breeze/shared';
import '@/lib/i18n';
import { formatNumber } from '@/lib/i18n/format';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { orgScopeKey, useOrgScope } from '@/hooks/useOrgScope';
import type { ObjectAction } from '../../shared/list/types';
import { Dialog } from '../../shared/Dialog';
import { focusLost } from '../../shared/overlayFocus';
import { showToast } from '../../shared/Toast';
import { ThreatActionDialog, threatActionLabel, type ThreatActionKind, type ThreatActionRequest } from '../ThreatActionDialog';
import { useThreatRequests } from '../threatRequests';
import { findingSourceLabel } from './findingLabels';
import {
  findingActionVerdict, findingInFlightReason, hasFindingAction, sendFindingAction, type SendResult,
} from './sendFindingActions';

export interface FindingActionsOptions {
  /** The finding of a key, also of a ticked row whose page is gone. */
  rowOf(key: string): FindingRow | undefined;
  /** Something was sent: the list is read again. */
  onChanged(): void;
  /** Where the focus goes when the whole of a result is closed and no other dialog or drawer is open. */
  focusTarget?(): HTMLElement | null;
}

export interface FindingActions {
  actions: ObjectAction<FindingRow, string>[];
  /** The open question, or the whole of a result; the page draws it once. */
  dialog: ReactNode;
  /** The action that was sent for the finding and has not changed its state yet. */
  pendingOf(key: string): FindingActionName | null;
}

/** In the order of the menu and the bar. */
const ACTIONS = ['quarantine', 'remove', 'restore', 'kill', 'rollback'] as const satisfies readonly FindingActionName[];
type SentAction = (typeof ACTIONS)[number];
/** What cannot be taken back; the rest is drawn as an ordinary entry. */
const FINAL: readonly SentAction[] = ['remove', 'kill', 'rollback'];
/** The names a result gives for one reason before it only counts. */
const NAMES_SHOWN = 3;
/** The longest name in a toast: a file name does not break, and would push the toast's buttons off a phone. */
const NAME_LENGTH = 24;
const shortened = (name: string): string => (name.length > NAME_LENGTH ? `${name.slice(0, NAME_LENGTH - 1)}…` : name);

/** An action that went out, or may have, and that the source does not show yet. */
interface SentEntry {
  action: SentAction;
  /** No clear answer came. */
  unclear: boolean;
  /** How the finding stood in every place that showed it: another word is the source's answer. */
  words: ReadonlySet<string>;
  /** The time of the last failure that was known then, on the server's clock; null when no server said. */
  failedAt: number | null;
}

// For the whole page, as `threatRequests`: what the drawer sent, the list knows.
let sentEntries: ReadonlyMap<FindingKey, readonly SentEntry[]> = new Map();
const NONE_SENT: typeof sentEntries = new Map();
const listeners = new Set<() => void>();
const readers = new Set<{ readonly current: FindingActionsOptions }>();
// The place that sent it can be gone before the result is read: one that is still there draws it.
let openReport: Report | null = null;
const publish = () => listeners.forEach((listener) => listener());

const wordOf = (row: FindingRow): string => `${row.state}/${row.status}`;

function setSentEntries(next: typeof sentEntries) {
  sentEntries = next;
  publish();
}

function setOpenReport(next: Report | null) {
  openReport = next;
  publish();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The finding as each list and drawer has it now. */
const shownNow = (key: FindingKey): FindingRow[] => [...readers].flatMap((reader) => reader.current.rowOf(key) ?? []);

type Standing = Pick<SentEntry, 'words' | 'failedAt'>;

/** NaN for a time that is none, which is later than nothing. */
const failureTime = (row: FindingRow): number => (row.lastActionFailure ? Date.parse(row.lastActionFailure.at) : -Infinity);

/** Asked before the first request: a device can answer while the others still wait for theirs. */
function standingBefore(rows: FindingRow[]): ReadonlyMap<FindingKey, Standing> {
  return new Map(rows.map((row) => {
    const places = [row, ...shownNow(row.key)];
    const times = places.filter((each) => each.lastActionFailure !== undefined).map(failureTime);
    return [row.key, { words: new Set(places.map(wordOf)), failedAt: times.length > 0 ? Math.max(...times) : null }];
  }));
}

/**
 * Whether the action failed after it was sent: later than the last failure that
 * was known then. Both times are the server's, for the web's own clock can differ.
 */
const failedSince = ({ action, failedAt }: SentEntry, row: FindingRow): boolean =>
  failedAt !== null && row.lastActionFailure?.action === action && failureTime(row) > failedAt;

/** Whether the finding still stands as it did when the action went out: neither another word nor a failure has come since. */
const holds = (entry: SentEntry, row: FindingRow): boolean => entry.words.has(wordOf(row)) && !failedSince(entry, row);

/** Whether a place shows the finding now as something else than the person was asked about. */
const changedSince = (action: SentAction, asked: FindingRow): boolean =>
  shownNow(asked.key).some((now) =>
    (now.device?.id ?? null) !== (asked.device?.id ?? null)
    || now.orgId !== asked.orgId
    || findingActionVerdict(action, now) !== true);

function rememberSent(action: SentAction, before: ReadonlyMap<FindingKey, Standing>, { sent, refused }: SendResult) {
  const next = new Map(sentEntries);
  const add = (key: FindingKey, unclear: boolean) => {
    const others = (next.get(key) ?? []).filter((entry) => entry.action !== action);
    next.set(key, [...others, { action, unclear, ...(before.get(key) ?? { words: new Set<string>(), failedAt: null }) }]);
  };
  for (const key of sent) add(key, false);
  for (const { key, mayHaveHappened } of refused) if (mayHaveHappened) add(key, true);
  setSentEntries(next);
}

export function _forgetSentActionsForTests(): void {
  setOpenReport(null);
  setSentEntries(NONE_SENT);
}

/** What the person was asked about. The rows stay as they were read then, whatever the list does. */
interface Question {
  action: SentAction;
  rows: FindingRow[];
  selected: number;
}

/** All of a result, for one that a toast is too small for. */
interface Report {
  message: string;
  groups: Array<[reason: string, names: string[]]>;
  warnings: string[];
}

function ResultReport({ report, onClose }: { report: Report; onClose(): void }) {
  const { t } = useTranslation('common');
  // The button that opened it went with its toast.
  useEffect(() => () => {
    if (!focusLost()) return;
    const above = [...document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')].at(-1);
    const target = above ?? [...readers].map((reader) => reader.current.focusTarget?.()).find(Boolean);
    target?.focus({ preventScroll: true });
  }, []);
  return (
    <Dialog open onClose={onClose} title={report.message} maxWidth="md" className="p-6">
      <div data-testid="threat-action-report">
        <h3 className="text-base font-semibold text-foreground">{report.message}</h3>
        {/* Focusable, so that the keyboard can scroll it. */}
        <div role="region" tabIndex={0} aria-label={report.message} className="mt-4 max-h-80 space-y-3 overflow-y-auto text-sm">
          {report.groups.map(([reason, names]) => (
            <section key={reason}>
              <p className="font-medium wrap-break-word">{reason}</p>
              <ul className="mt-1 space-y-1 text-muted-foreground">
                {names.map((name, index) => <li key={index} className="wrap-anywhere">{name}</li>)}
              </ul>
            </section>
          ))}
          {report.warnings.map((warning) => <p key={warning} className="wrap-break-word">{warning}</p>)}
        </div>
      </div>
      <div className="mt-6 flex justify-end">
        <button type="button" onClick={onClose} className="rounded-md border px-4 py-2 text-sm font-medium text-foreground hover:bg-muted">
          {t('actions.close')}
        </button>
      </div>
    </Dialog>
  );
}

function requestOf({ action, rows, selected }: Question): ThreatActionRequest {
  const s1Count = rows.filter((row) => row.kind === 's1').length;
  const kind: ThreatActionKind = action === 'quarantine' && s1Count === rows.length ? 's1Quarantine' : action;
  return {
    action: kind,
    selected,
    s1Count,
    targets: rows.map((row) => ({
      id: row.key,
      threatName: row.title,
      deviceId: row.device?.id ?? null,
      deviceName: row.device?.hostname ?? null,
      deviceDisplayName: row.device?.displayName,
      orgId: row.orgId,
      filePath: row.filePath,
    })),
  };
}

const isHttps = (link: string | null): link is string => link !== null && URL.canParse(link) && new URL(link).protocol === 'https:';

/** The actions of the rows and the bulk bar. */
export function useFindingActions(options: FindingActionsOptions): FindingActions {
  const { t } = useTranslation(['threatActions', 'security', 'common']);
  const { t: tSecurity } = useTranslation('security');
  const inFlight = useThreatRequests();
  const entries = useSyncExternalStore(subscribe, () => sentEntries, () => NONE_SENT);
  const [question, setQuestion] = useState<Question | null>(null);
  // It does not outlive the organization it was asked in. One that only becomes known is no switch.
  const scope = useOrgScope();
  const organization = scope.ready ? orgScopeKey(scope) : null;
  const [askedIn, setAskedIn] = useState(organization);
  if (askedIn !== organization) {
    setAskedIn(organization);
    if (askedIn !== null) setQuestion(null);
  }

  const latest = useRef(options);
  latest.current = options;
  const report = useSyncExternalStore(subscribe, () => ([...readers][0] === latest ? openReport : null), () => null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    readers.add(latest);
    publish();
    return () => {
      mounted.current = false;
      readers.delete(latest);
      // The next page does not start with it.
      setOpenReport(readers.size > 0 ? openReport : null);
    };
  }, []);

  // The source has answered: the finding stands differently now, and may come to stand as before.
  // Not while another place still shows its old word. A failure is one wherever it is read.
  useEffect(() => {
    const moved = (key: FindingKey, entry: SentEntry) => {
      const shown = shownNow(key);
      return shown.some((row) => failedSince(entry, row)) || (shown.length > 0 && !shown.some((row) => entry.words.has(wordOf(row))));
    };
    if (![...sentEntries].some(([key, list]) => list.some((entry) => moved(key, entry)))) return;
    const kept = [...sentEntries].map(([key, list]) => [key, list.filter((entry) => !moved(key, entry))] as const);
    setSentEntries(new Map(kept.filter(([, list]) => list.length > 0)));
  });

  /** Read from the store itself: it can have changed since the last render. */
  const heldReason = (action: SentAction, row: FindingRow): string | null => {
    const entry = sentEntries.get(row.key)?.find((each) => each.action === action && holds(each, row));
    if (!entry) return null;
    return entry.unclear ? t('threatActions:held.unclear') : t('threatActions:held.sent');
  };

  const verdictOf = (action: SentAction, given: FindingRow): true | { reason: string } => {
    // A tick can be older than the last read.
    const row = options.rowOf(given.key) ?? given;
    const verdict = findingActionVerdict(action, row);
    if (verdict !== true) return verdict;
    const reason = findingInFlightReason(row, (key) => inFlight.has(key)) ?? heldReason(action, row);
    return reason === null ? true : { reason };
  };

  const tell = (action: SentAction, rows: FindingRow[], { sent, refused, notSent, warnings = [] }: SendResult) => {
    const label = threatActionLabel(tSecurity, action);
    const severalOrgs = new Set(rows.map((row) => row.orgId)).size > 1;
    const nameOf = (key: FindingKey, fit: (name: string) => string, organization?: 'organization'): string => {
      const row = rows.find((each) => each.key === key);
      if (!row) return key;
      const device = deviceDisplayLabel(row.device?.displayName, row.device?.hostname, t('security:threatActionDialog.unknownDevice'));
      const names = { threat: fit(row.title), device: fit(device) };
      return organization && severalOrgs
        ? t('security:threatActionDialog.targetInOrganization', { ...names, organization: fit(row.orgName) })
        : t('security:threatActionDialog.target', names);
    };
    // Those that somebody has to look after come first: a toast shows only three lines.
    const unclearFirst = [...refused.filter((each) => each.mayHaveHappened), ...refused.filter((each) => !each.mayHaveHappened), ...notSent];
    const groups = new Map<string, FindingKey[]>();
    for (const { key, reason } of unclearFirst) groups.set(reason, [...(groups.get(reason) ?? []), key]);
    const lines = [...groups].map(([reason, all]) => {
      const names = all.slice(0, NAMES_SHOWN).map((key) => nameOf(key, shortened)).join(', ');
      const more = all.length - NAMES_SHOWN;
      return `${reason} (${more > 0 ? t('common:list.bulkResult.namesMore', { names, more: formatNumber(more) }) : names})`;
    });
    const detail = [...lines, ...warnings].join(' · ');
    const message = groups.size === 0
      ? t('threatActions:result.sent', { action: label, count: sent.length })
      : sent.length === 0
        ? t('threatActions:result.none', { action: label, count: rows.length })
        : t('threatActions:result.some', { action: label, sent: formatNumber(sent.length), total: formatNumber(rows.length) });
    if (detail === '') {
      showToast({ type: 'success', message });
      return;
    }
    const whole: Report = { message, groups: [...groups].map(([reason, all]) => [reason, all.map((key) => nameOf(key, String, 'organization'))]), warnings };
    showToast({
      type: 'warning',
      message,
      detail,
      // What went wrong is not taken away before it is read.
      duration: 0,
      ...(readers.size > 0 ? { action: { label: t('threatActions:result.showAll'), onClick: () => {
        if (readers.size > 0) setOpenReport(whole);
        // The toast stays from page to page, and closes with its button: another page can only tell it again.
        else showToast({ type: 'warning', message, detail, duration: 0 });
      } } } : {}),
    });
  };

  const send = async ({ action, rows }: Question) => {
    // Another question, such as the drawer's, can have been answered since this one was asked.
    const held = rows.flatMap((row) => {
      const reason = heldReason(action, row) ?? (changedSince(action, row) ? t('threatActions:send.changed') : null);
      return reason === null ? [] : [{ key: row.key, reason }];
    });
    const heldKeys = new Set(held.map(({ key }) => key));
    const free = rows.filter((row) => !heldKeys.has(row.key));
    const before = standingBefore(free);
    try {
      const answer = await sendFindingAction(action, free);
      const result = { ...answer, notSent: [...held, ...answer.notSent] };
      rememberSent(action, before, result);
      // The sign-in redirect says the rest.
      if (result.signedOut && result.sent.length + result.refused.length === 0) return;
      tell(action, rows, result);
    } catch (err) {
      console.error(`[threats] sending "${action}" failed`, err);
      showToast({ type: 'error', message: t('threatActions:send.failed') });
    }
    // The drawer can be closed by now, and the list behind it still shows the rows.
    if (mounted.current) latest.current.onChanged();
    else for (const reader of [...readers]) reader.current.onChanged();
  };

  const actions = ACTIONS.map((action): ObjectAction<FindingRow, string> => ({
    id: action,
    label: threatActionLabel(tSecurity, action),
    permission: 'devices:execute',
    surfaces: ['row', 'bulk'],
    confirm: FINAL.includes(action) ? 'destructive' : 'none',
    explainIneligible: true,
    // A set that only the server knows cannot be named in the question.
    matching: false,
    visibleFor: (row) => hasFindingAction(action, row),
    appliesTo: (row) => verdictOf(action, row),
    run: async (targets) => {
      if (targets.mode !== 'ids') return;
      const rows = targets.ids.flatMap((id) => options.rowOf(id) ?? []).filter((row) => verdictOf(action, row) === true);
      if (rows.length === 0) showToast({ type: 'warning', message: t('threatActions:noneLeft') });
      else setQuestion({ action, rows, selected: targets.ids.length });
    },
  }));
  actions.push({
    id: 'open_vendor',
    label: t('threatActions:openVendor'),
    rowLabel: (row) => t('threatActions:openInVendor', { source: findingSourceLabel(row.source) }),
    surfaces: ['row'],
    visibleFor: (row) => isHttps(row.vendorLink),
    appliesTo: () => true,
    run: async (targets) => {
      const link = targets.mode === 'ids' ? options.rowOf(targets.ids[0] ?? '')?.vendorLink ?? null : null;
      if (isHttps(link)) window.open(link, '_blank', 'noopener,noreferrer');
    },
  });

  return {
    actions,
    dialog: (question || report) && (
      <>
        {report && <ResultReport report={report} onClose={() => setOpenReport(null)} />}
        {question && (
          <ThreatActionDialog
            request={requestOf(question)}
            onClose={() => setQuestion(null)}
            onConfirm={() => {
              setQuestion(null);
              void send(question);
            }}
          />
        )}
      </>
    ),
    pendingOf: (key) => {
      const row = options.rowOf(key);
      const list = entries.get(key as FindingKey) ?? [];
      return list.findLast((entry) => !entry.unclear && (!row || holds(entry, row)))?.action ?? null;
    },
  };
}
