import { useEffect, useRef } from 'react';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { fetchWithAuth } from '@/stores/auth';
import { useOnWindowReturn } from '../../hooks/useOnWindowReturn';
import { readBody, type Read } from '../shared/states';
import { rowsIn } from './readListBody';
import { SCANS_TABS, type ScansView } from './scansHash';
import { isRecordId } from './useAddressKeys';
import { useListPaging } from './useListPaging';
import { useListRead } from './useListRead';

export type ScanRecord = {
  id: string;
  deviceId: string;
  deviceName: string;
  deviceDisplayName?: string | null;
  orgId?: string | null;
  orgName?: string | null;
  scanType: 'quick' | 'full' | 'custom';
  status: 'queued' | 'running' | 'completed' | 'failed' | 'timed_out' | 'cancelled' | 'expired';
  /** It runs for the server; the device was not reached with its command yet. */
  waitingForDevice?: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  threatsFound: number;
  durationSeconds: number | null;
  /** The reason recorded for a failed scan, mostly the device's; null where there is none. */
  failureReason?: string | null;
  ruleSetErrors?: Array<{ code?: string }> | null;
};

/** The sweep whose failed scans are shown, in the address beside the keys of `scansHash.ts`, which leave it as it is. */
const FAILED_OF_KEY = 'scans.failedOf';

/** The address of the failed scans of a sweep. */
export const failedScansHash = (sweepId: string): string => writeHashKeys('#scans', { [FAILED_OF_KEY]: [sweepId] }, SCANS_TABS);

export const parseFailedOf = (hash: string): string | null => {
  const id = parseHashGrammar(hash, SCANS_TABS).params[FAILED_OF_KEY]?.[0];
  return isRecordId(id) ? id : null;
};

/** The address with all scans in place of those of a sweep; the pages were of that list. */
export const allScansHash = (hash: string): string =>
  writeHashKeys(hash, { [FAILED_OF_KEY]: null, state: null, page: null, asOf: null, active: null }, SCANS_TABS);

export const SCANS_PAGE_SIZE = 25;
/** The scans are read again this often while the page is open, as the sweeps are. */
const POLL_MS = 10_000;
/** The history changes when a running scan ends. This often it is read all the same, for one that began and ended between two reads. */
const HISTORY_EVERY = 6;

interface ScansAnswer {
  /** The question it answers. */
  url: string;
  /** The sweep in that question; null for all scans. */
  sweepId: string | null;
  rows: ScanRecord[];
  total: number;
  totalPages: number;
  asOf: string | null;
}

export interface ScansPage {
  read: Read<ScansAnswer>;
  page: number;
  goToPage: (page: number) => void;
  /** Of the list, also while one of its pages cannot be read; null while it is not known. */
  total: number | null;
  /** Another page or filter is being read; the rows are of the earlier one. */
  turning: boolean;
}

async function readScans(url: string, signal: AbortSignal): Promise<ScansAnswer> {
  const { data, pagination, asOf } = await readBody<{
    data?: ScanRecord[];
    pagination?: { total: number; totalPages: number };
    asOf?: string;
  }>(await fetchWithAuth(url, { signal }));
  const rows = rowsIn(data);
  return { url, sweepId: new URLSearchParams(url.split('?')[1]).get('sweepId'), rows, total: pagination?.total ?? rows.length, totalPages: pagination?.totalPages ?? 1, asOf: asOf ?? null };
}

type TurnPage = (page: number, asOf: string | null, replace: boolean) => void;

function useScansPage(listKey: string, sweepId: string | null, page: number, asOf: string | undefined, goToPage: TurnPage, shown = true) {
  const url = `${listKey}${page > 1 ? `&page=${page}` : ''}${asOf ? `&asOf=${encodeURIComponent(asOf)}` : ''}`;
  const latest = useListRead(shown ? url : null, readScans, { keepOnFailure: (data) => data.rows.length > 0 });
  // Rows of another page or filter stay until the answer. Those of another sweep do not: the page says whose they are.
  const answer = latest.data !== null && latest.data.sweepId !== sweepId ? { ...latest, data: null, busy: false } : latest;
  // The moment of the list that is shown: a later page is of the same list. A page
  // past the last one leaves no entry in the history: Back would lead here again.
  const turnTo = (next: number) =>
    goToPage(next, asOf ?? answer.data?.asOf ?? null, !answer.busy && answer.data !== null && page > answer.data.totalPages);
  const { read, known } = useListPaging(answer, {
    listKey,
    page,
    goToPage: turnTo,
    rowsOf: (data: ScansAnswer) => data.rows.length,
    pagesOf: (data: ScansAnswer) => data.totalPages,
  });
  return {
    answer,
    shown: { read, page, goToPage: turnTo, total: known?.total ?? null, turning: read.data !== null && read.data.url !== url } satisfies ScansPage,
  };
}

/** Whether to read again unasked: not while a read is out, nor in place of an error that has its own Retry. */
const canRefresh = (read: Read<unknown>) => !read.loading && !(read.error && read.data === null);

/** `replace`: in place of the present entry in the history of the browser. */
export type ChangeScansView = (view: ScansView, options?: { replace?: boolean }) => void;

export interface FleetScansRead {
  active: ScansPage;
  history: ScansPage;
  denied: boolean;
  reload(): void;
}

/**
 * The scans of all devices the user may see: the running ones, and the ended ones
 * by pages. Read again while the page is open and seen. A later page of the
 * history stays as it is: it is of the moment its first page was read.
 * `failedOf` leaves only the failed scans of that sweep in the history; while it is
 * undefined the address has not been read, and nothing is asked for.
 */
export function useFleetScans(view: ScansView, onViewChange: ChangeScansView, failedOf: string | null | undefined): FleetScansRead {
  const { device, page = 1, asOf, active: activePage = 1 } = view;
  const list = (state: 'active' | 'ended') =>
    `/security/scans?state=${state}&limit=${SCANS_PAGE_SIZE}${device ? `&deviceId=${encodeURIComponent(device)}` : ''}${failedOf ? `&sweepId=${failedOf}${state === 'ended' ? '&status=failed' : ''}` : ''}`;
  // Both lists may turn their page at the same time; the second must not undo the first.
  const latestView = useRef(view);
  latestView.current = view;
  const change = (pages: Pick<ScansView, 'page' | 'asOf' | 'active'>, replace: boolean) => {
    latestView.current = { ...latestView.current, ...pages };
    onViewChange(latestView.current, { replace });
  };
  const active = useScansPage(list('active'), failedOf ?? null, activePage, undefined, (next, _moment, replace) =>
    change({ active: next > 1 ? next : undefined }, replace), failedOf !== undefined);
  const history = useScansPage(list('ended'), failedOf ?? null, page, page > 1 ? asOf : undefined, (next, moment, replace) =>
    change({ page: next > 1 ? next : undefined, asOf: next > 1 && moment ? moment : undefined }, replace), failedOf !== undefined && (Boolean(failedOf) || view.state !== 'active'));

  // A running scan that leaves the list has ended: then the history has a new row.
  const running = active.answer.data;
  // A read that is out is not started anew for it, but once more after its answer.
  const seen = useRef<{ url: string; content: string } | null>(null);
  const owed = useRef(false);
  const content = running && `${running.total} ${running.rows.map((scan) => scan.id).join()}`;
  const live = page === 1;
  const historyOut = history.answer.loading;
  useEffect(() => {
    if (running && content !== null) {
      const before = seen.current;
      seen.current = { url: running.url, content };
      if (before && before.url === running.url && before.content !== content) owed.current = true;
    }
    if (!owed.current || historyOut) return;
    owed.current = false;
    if (live && canRefresh(history.answer)) history.answer.reload();
  }, [running, content, live, historyOut]);

  const polls = useRef(0);
  const refresh = (all: boolean) => {
    if (canRefresh(active.answer)) active.answer.reload();
    if (all && live && canRefresh(history.answer)) history.answer.reload();
  };
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      polls.current += 1;
      latest.current(polls.current % HISTORY_EVERY === 0);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, []);
  useOnWindowReturn(() => latest.current(true));

  return {
    active: active.shown,
    history: history.shown,
    denied: active.answer.error?.kind === 'forbidden' || history.answer.error?.kind === 'forbidden',
    reload: () => {
      active.answer.reload();
      history.answer.reload();
    },
  };
}
