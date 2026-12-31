// The results of a patch job: what each one is called, which rows the list
// shows, and what it can be filtered by. The server does this for each page it
// sends (`services/patchJobResultRows.ts`). An older server sends every result,
// and the list searches, filters and sorts them in the browser.
import type { TFunction } from 'i18next';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { asksForKnownValues, valueFilterSupports } from '../backup/valueFilter';
import { isGroup, quickFilterOn, toggleQuickFilter } from '../shared/filter/filterGroup';
import type { FilterSupports, QuickFilter } from '../shared/filter/types';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import type { ListQueryState } from '../shared/list/types';
import { PATCH_CHIP } from './patchChips';

type T = TFunction<'patches'>;

export type PatchJobResultRow = {
  id: string;
  deviceId: string;
  deviceHostname: string | null;
  deviceDisplayName: string | null;
  deviceStatus: string | null;
  siteId: string | null;
  siteName: string | null;
  patchId: string | null;
  patchTitle: string | null;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  rebootRequired: boolean;
  /** Never filled by the server: whether the device restarted since is `restartedAt`. */
  rebootedAt: string | null;
  /** When the device last started, if that was after this result; undefined from a server that does not say. */
  restartedAt: string | null | undefined;
  errorMessage: string | null;
  /** #13202: why the job's restart of the device was held; carried on the device's summary row. */
  restartHoldReason: string | null;
};

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

export function normalizeResult(row: Record<string, unknown>): PatchJobResultRow {
  return {
    id: String(row.id ?? ''),
    deviceId: String(row.deviceId ?? ''),
    deviceHostname: text(row.deviceHostname),
    deviceDisplayName: text(row.deviceDisplayName),
    deviceStatus: text(row.deviceStatus),
    siteId: text(row.siteId),
    siteName: text(row.siteName),
    patchId: text(row.patchId),
    patchTitle: text(row.patchTitle),
    status: text(row.status) ?? '',
    startedAt: text(row.startedAt),
    completedAt: text(row.completedAt),
    rebootRequired: Boolean(row.rebootRequired),
    rebootedAt: text(row.rebootedAt),
    restartedAt: row.restartedAt === undefined ? undefined : text(row.restartedAt),
    errorMessage: text(row.errorMessage),
    restartHoldReason: text(row.restartHoldReason),
  };
}

/**
 * What a result says, the ones to look at first. `restartHeld` is a device whose
 * only row carries a held restart; `other` is a status this version does not know.
 */
export const RESULT_STATES = ['failed', 'restartHeld', 'restartNeeded', 'other', 'running', 'queued', 'pending', 'skipped', 'completed'] as const;
export type ResultState = (typeof RESULT_STATES)[number];

const SERVER_STATES: readonly string[] = ['pending', 'queued', 'running', 'completed', 'failed', 'skipped'] satisfies ResultState[];

export const RESULT_STATE_CHIP: Record<ResultState, string> = {
  failed: PATCH_CHIP.bad,
  restartHeld: PATCH_CHIP.warn,
  restartNeeded: PATCH_CHIP.warn,
  other: PATCH_CHIP.neutral,
  running: PATCH_CHIP.info,
  queued: PATCH_CHIP.neutral,
  pending: PATCH_CHIP.neutral,
  skipped: PATCH_CHIP.neutral,
  completed: PATCH_CHIP.good,
};

/**
 * The device's summary row (no patch) exists only to carry a restart hold when
 * it is a clean "completed" row with nothing else to say. It is no result of a
 * patch, so it is listed only for a device that has no other row.
 */
function isHoldOnly(row: PatchJobResultRow): boolean {
  return row.patchId === null && row.restartHoldReason !== null && row.status === 'completed' && row.errorMessage === null && !row.rebootRequired;
}

function stateOf(row: PatchJobResultRow): ResultState {
  if (isHoldOnly(row)) return 'restartHeld';
  // A skipped or failed row can carry the flag of an update that was never installed.
  if (row.status === 'completed' && row.rebootRequired && row.rebootedAt === null && !row.restartedAt) return 'restartNeeded';
  return SERVER_STATES.includes(row.status) ? (row.status as ResultState) : 'other';
}

export interface PatchJobResult extends PatchJobResultRow {
  state: ResultState;
  deviceName: string;
  /** Why the restart of the device was held; the same on each of its rows, and drawn on one of them. */
  hold: string | null;
}

const nameOf = (row: PatchJobResultRow): string => deviceDisplayLabel(row.deviceDisplayName, row.deviceHostname, row.deviceId);
const isState = (value: unknown): value is ResultState => (RESULT_STATES as readonly unknown[]).includes(value);

/** A row of a page, which the server already folded and named the state of. */
export function pagedResult(raw: Record<string, unknown>): PatchJobResult {
  const row = normalizeResult(raw);
  return { ...row, state: isState(raw.state) ? raw.state : 'other', deviceName: nameOf(row), hold: text(raw.deviceRestartHoldReason) };
}

/** How many results of the job each state finds, and all of them; null when the answer has none. */
export type ResultCounts = Record<ResultState | 'total', number>;
export function resultCountsOf(value: unknown): ResultCounts | null {
  const counts = (value ?? {}) as Partial<ResultCounts>;
  return [...RESULT_STATES, 'total' as const].every((key) => typeof counts[key] === 'number') ? (counts as ResultCounts) : null;
}

/** One row for each device and patch, with the held restart of its device. */
export function listedResults(rows: readonly PatchJobResultRow[]): PatchJobResult[] {
  const holds = new Map<string, string>();
  for (const row of rows) if (row.restartHoldReason !== null && !holds.has(row.deviceId)) holds.set(row.deviceId, row.restartHoldReason);
  const listed = new Set(rows.filter((row) => !isHoldOnly(row)).map((row) => row.deviceId));
  const results: PatchJobResult[] = [];
  for (const row of rows) {
    if (isHoldOnly(row)) {
      if (listed.has(row.deviceId)) continue;
      listed.add(row.deviceId);
    }
    results.push({ ...row, state: stateOf(row), deviceName: nameOf(row), hold: holds.get(row.deviceId) ?? null });
  }
  return results;
}

/** Leaves the held restart on the first of a device's rows among those drawn. */
export function holdOncePerDevice(rows: readonly PatchJobResult[]): Array<{ row: PatchJobResult }> {
  const shown = new Set<string>();
  return rows.map((row) => {
    if (row.hold === null) return { row };
    if (shown.has(row.deviceId)) return { row: { ...row, hold: null } };
    shown.add(row.deviceId);
    return { row };
  });
}

/** `restartsKnown`: the server says whether a device restarted since, so one that needed a restart still waits for it. */
export const resultStateLabels = (t: T, restartsKnown = false): Record<ResultState, string> => ({
  failed: t('patches:patchJobDetail.states.failed'),
  restartHeld: t('patches:patchJobDetail.states.restartHeld'),
  restartNeeded: restartsKnown ? t('patches:patchJobDetail.states.restartWaiting') : t('patches:patchJobDetail.states.restartNeeded'),
  other: t('patches:patchJobDetail.states.other'),
  running: t('patches:patchJobDetail.states.running'),
  queued: t('patches:patchJobDetail.states.queued'),
  pending: t('patches:patchJobDetail.states.pending'),
  skipped: t('patches:patchJobDetail.states.skipped'),
  completed: t('patches:patchJobDetail.states.completed'),
});

export function resultStateText(t: T, row: PatchJobResult): string {
  const label = resultStateLabels(t, row.restartedAt !== undefined)[row.state];
  return row.state === 'other' && row.status !== '' ? t('patches:patchJobDetail.states.otherNamed', { status: row.status }) : label;
}

export function patchJobResultFilterFields(t: T, restartsKnown = false): FilterFieldDefinition[] {
  return [{
    key: 'state', label: t('patches:patchJobDetail.columns.status'), category: 'patchJobResult', categoryLabel: t('patches:patchJobDetail.resultsObject'),
    type: 'enum', operators: ['equals', 'in'], enumValues: [...RESULT_STATES], enumLabels: resultStateLabels(t, restartsKnown),
  }];
}

const quickStates = (t: T, restartsKnown: boolean): QuickFilter[] => {
  const labels = resultStateLabels(t, restartsKnown);
  return (['failed', 'skipped', 'restartNeeded'] as const).map((value) => ({
    id: value, label: labels[value], condition: { field: 'state', operator: 'equals', value },
  }));
};

/** The same over pages. The server counts the whole job, so beside a search, which would leave fewer, no number is given. */
export function pagedQuickFilters(t: T, counts: ResultCounts, search: string): QuickFilter[] {
  return quickStates(t, true).map((chip) => (search.trim() === '' ? { ...chip, count: counts[chip.id as ResultState] } : chip));
}

/** The states a person looks for first, each with how many rows a press on it would list. */
export function resultQuickFilters(t: T, rows: readonly PatchJobResult[], { filter, search }: Pick<ListQueryState, 'filter' | 'search'>): QuickFilter[] {
  const chips = quickStates(t, false);
  return chips.map((chip) => {
    // What the bar itself does with a press. One that turns the chip off keeps the number of the list it is part of.
    const pressed = toggleQuickFilter(filter, chip, chips, () => true);
    const next = quickFilterOn(pressed, chip, () => true) ? pressed : filter;
    return { ...chip, count: rows.filter((row) => matchesResult(row, { filter: next, search })).length };
  });
}

const isApplicable = (condition: FilterCondition): boolean => condition.field === 'state' && asksForKnownValues(condition, isState);

export const resultFilterSupports = (reason: string): FilterSupports => valueFilterSupports(isApplicable, reason);

/** The states a filter asks for, any of them; null for a filter that says more than that. */
export function statesAsked(entry: FilterConditionGroup['conditions'][number]): ResultState[] | null {
  if (!isGroup(entry)) return isApplicable(entry) ? ([entry.value].flat() as ResultState[]) : null;
  if (entry.operator === 'AND' && entry.conditions.length > 1) return null;
  const parts = entry.conditions.map(statesAsked);
  return parts.some((part) => part === null) ? null : [...new Set(parts.flat() as ResultState[])];
}

/** The server takes a list of states, so a filter must be one. */
export const pagedFilterSupports = (reason: string): FilterSupports => (filter) => {
  const known = resultFilterSupports(reason)(filter);
  return !known.ok || statesAsked(filter) !== null ? known : { ok: false, unsupported: [{ path: [], reason }] };
};

/** A held restart is one of the device, so each of its rows is found by it, whatever became of the update. */
const isIn = (row: PatchJobResult, state: unknown): boolean => state === row.state || (state === 'restartHeld' && row.hold !== null);

function meets(entry: FilterConditionGroup['conditions'][number], row: PatchJobResult): boolean {
  if (isGroup(entry)) return entry.operator === 'OR' ? entry.conditions.some((c) => meets(c, row)) : entry.conditions.every((c) => meets(c, row));
  return Array.isArray(entry.value) ? (entry.value as unknown[]).some((state) => isIn(row, state)) : isIn(row, entry.value);
}

/** Whether the result is in the list. The search looks in the names of its device and its patch. */
export function matchesResult(row: PatchJobResult, { filter, search }: Pick<ListQueryState, 'filter' | 'search'>): boolean {
  const query = search.trim().toLowerCase();
  if (query !== '' && ![row.deviceName, row.deviceHostname ?? '', row.patchTitle ?? ''].some((name) => name.toLowerCase().includes(query))) return false;
  return filter === null || meets(filter, row);
}
