// The provider actions of a finding: what the row menu, the bulk bar and the
// drawer offer, the question before it, and the one result after it.
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { FindingActionName, FindingKey, FindingRow } from '@breeze/shared';
import '@/lib/i18n';
import { formatNumber } from '@/lib/i18n/format';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import type { ObjectAction } from '../../shared/list/types';
import { showToast } from '../../shared/Toast';
import { ThreatActionDialog, threatActionLabel, type ThreatActionKind, type ThreatActionRequest } from '../ThreatActionDialog';
import { useThreatRequests } from '../threatRequests';
import { findingSourceLabel } from './findingLabels';
import {
  findingActionVerdict, findingInFlightReason, findingRequestKey, hasFindingAction, sendFindingAction, type SendResult,
} from './sendFindingActions';

export interface FindingActionsOptions {
  /** The finding of a key, also of a ticked row whose page is gone. */
  rowOf(key: string): FindingRow | undefined;
  /** Something was sent: the list is read again. */
  onChanged(): void;
}

export interface FindingActions {
  actions: ObjectAction<FindingRow, string>[];
  /** The open question; the page draws it once. */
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

/** An action that went out, or may have, and that the source does not show yet. */
interface SentEntry {
  action: SentAction;
  /** No clear answer came. */
  unclear: boolean;
  /** How the finding stood in every place that showed it: another word is the source's answer. */
  words: ReadonlySet<string>;
}

// For the whole page, as `threatRequests`: what the drawer sent, the list knows.
let sentEntries: ReadonlyMap<FindingKey, readonly SentEntry[]> = new Map();
const NONE_SENT: typeof sentEntries = new Map();
const listeners = new Set<() => void>();
const readers = new Set<{ readonly current: FindingActionsOptions }>();

const wordOf = (row: FindingRow): string => `${row.state}/${row.status}`;

function setSentEntries(next: typeof sentEntries) {
  sentEntries = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function rememberSent(action: SentAction, rows: FindingRow[], { sent, refused }: SendResult) {
  const next = new Map(sentEntries);
  const add = (key: FindingKey, unclear: boolean) => {
    const words = new Set(rows.filter((row) => row.key === key).map(wordOf));
    for (const reader of readers) {
      const shown = reader.current.rowOf(key);
      if (shown) words.add(wordOf(shown));
    }
    next.set(key, [...(next.get(key) ?? []).filter((entry) => entry.action !== action), { action, unclear, words }]);
  };
  for (const key of sent) add(key, false);
  for (const { key, mayHaveHappened } of refused) if (mayHaveHappened) add(key, true);
  setSentEntries(next);
}

export function _forgetSentActionsForTests(): void {
  setSentEntries(NONE_SENT);
}

/** What the person was asked about. The rows stay as they were read then, whatever the list does. */
interface Question {
  action: SentAction;
  rows: FindingRow[];
  selected: number;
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

  const latest = useRef(options);
  latest.current = options;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    readers.add(latest);
    return () => {
      mounted.current = false;
      readers.delete(latest);
    };
  }, []);

  // The source has answered: the finding stands differently now, and may come to stand as before.
  useEffect(() => {
    const moved = (key: FindingKey, entry: SentEntry) => {
      const row = latest.current.rowOf(key);
      return row !== undefined && !entry.words.has(wordOf(row));
    };
    if (![...sentEntries].some(([key, list]) => list.some((entry) => moved(key, entry)))) return;
    const kept = [...sentEntries].map(([key, list]) => [key, list.filter((entry) => !moved(key, entry))] as const);
    setSentEntries(new Map(kept.filter(([, list]) => list.length > 0)));
  });

  /** Read from the store itself: it can have changed since the last render. */
  const heldReason = (action: SentAction, row: FindingRow): string | null => {
    const entry = sentEntries.get(row.key)?.find((each) => each.action === action && each.words.has(wordOf(row)));
    if (!entry) return null;
    return entry.unclear ? t('threatActions:held.unclear') : t('threatActions:held.sent');
  };

  const verdictOf = (action: SentAction, given: FindingRow): true | { reason: string } => {
    // A tick can be older than the last read.
    const row = options.rowOf(given.key) ?? given;
    const verdict = findingActionVerdict(action, row);
    if (verdict !== true) return verdict;
    if (inFlight.has(findingRequestKey(row))) return { reason: findingInFlightReason(row) };
    const reason = heldReason(action, row);
    return reason === null ? true : { reason };
  };

  const tell = (action: SentAction, rows: FindingRow[], { sent, refused, notSent, warnings = [] }: SendResult) => {
    const label = threatActionLabel(tSecurity, action);
    const nameOf = (key: FindingKey): string => {
      const row = rows.find((each) => each.key === key);
      if (!row) return key;
      const device = deviceDisplayLabel(row.device?.displayName, row.device?.hostname, t('security:threatActionDialog.unknownDevice'));
      return t('security:threatActionDialog.target', { threat: row.title, device });
    };
    const byReason = new Map<string, FindingKey[]>();
    for (const { key, reason } of [...refused, ...notSent]) byReason.set(reason, [...(byReason.get(reason) ?? []), key]);
    const reasons = [...byReason].map(([reason, keys]) => {
      const names = keys.slice(0, NAMES_SHOWN).map(nameOf).join(', ');
      const more = keys.length - NAMES_SHOWN;
      return `${reason} (${more > 0 ? t('common:list.bulkResult.namesMore', { names, more: formatNumber(more) }) : names})`;
    });
    const detail = [...reasons, ...warnings].join(' · ');
    const message = reasons.length === 0
      ? t('threatActions:result.sent', { action: label, count: sent.length })
      : t('threatActions:result.some', { action: label, sent: formatNumber(sent.length), total: formatNumber(rows.length) });
    // What went wrong is not taken away before it is read.
    showToast(detail === '' ? { type: 'success', message } : { type: 'warning', message, detail, duration: 0 });
  };

  const send = async ({ action, rows }: Question) => {
    // Another question, such as the drawer's, can have been answered since this one was asked.
    const held = rows.flatMap((row) => {
      const reason = heldReason(action, row);
      return reason === null ? [] : [{ key: row.key, reason }];
    });
    const heldKeys = new Set(held.map(({ key }) => key));
    const free = rows.filter((row) => !heldKeys.has(row.key));
    try {
      const answer = await sendFindingAction(action, free);
      const result = { ...answer, notSent: [...held, ...answer.notSent] };
      rememberSent(action, rows, result);
      if (result.signedOut) return;
      tell(action, rows, result);
    } catch (err) {
      console.error(`[threats] sending "${action}" failed`, err);
      showToast({ type: 'error', message: t('threatActions:send.failed') });
    }
    if (mounted.current) latest.current.onChanged();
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
    dialog: question && (
      <ThreatActionDialog
        request={requestOf(question)}
        onClose={() => setQuestion(null)}
        onConfirm={() => {
          setQuestion(null);
          void send(question);
        }}
      />
    ),
    pendingOf: (key) => {
      const row = options.rowOf(key);
      const list = entries.get(key as FindingKey) ?? [];
      return list.findLast((entry) => !entry.unclear && (!row || entry.words.has(wordOf(row))))?.action ?? null;
    },
  };
}
