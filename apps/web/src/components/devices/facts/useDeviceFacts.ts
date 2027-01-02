/**
 * The facts the server offers this person (`GET /devices/query/fields`, #15690).
 * One read per signed-in user, kept in memory and shared by every list. No
 * answer (an older server, a failed read, an unreadable body) means no facts:
 * the lists are then exactly what they were before there were any.
 */
import { useEffect, useLayoutEffect, useSyncExternalStore } from 'react';
import { DEVICE_FACT_FAMILIES, type DeviceFactFamily, type DeviceFactsAnswer } from '@breeze/shared';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';

/** A list that needs the answer waits this long for it, then loads without facts. An answer that comes later still counts. */
export const FACTS_WAIT_MS = 3_000;

export interface DeviceFactsState {
  /** The read is under way and still worth waiting for. */
  waiting: boolean;
  /** The read is under way, waited for or not: what the address names is not refused yet. */
  asking: boolean;
  answer: DeviceFactsAnswer | null;
}

const NONE: DeviceFactsState = { waiting: false, asking: false, answer: null };
const WAITING: DeviceFactsState = { waiting: true, asking: true, answer: null };
/** Still under way, and no longer waited for: a slow answer, or a second try. */
const ASKING: DeviceFactsState = { waiting: false, asking: true, answer: null };

interface Memory {
  userId: string;
  /** Where it was asked: a read that brought nothing is tried again on another page. */
  path: string;
  state: DeviceFactsState;
}

let memory: Memory | null = null;
const listeners = new Set<() => void>();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isLimit = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/** The answer as this page reads it: a family it does not know is left out. Null for any other body. */
export function readFactsAnswer(body: unknown): DeviceFactsAnswer | null {
  if (!isRecord(body) || !isRecord(body.families) || !isRecord(body.limits)) return null;
  const { projections, exportProjectionColumns, classAllSort } = body.limits;
  if (!isLimit(projections) || !isLimit(exportProjectionColumns) || typeof classAllSort !== 'boolean') return null;
  const families: Partial<Record<DeviceFactFamily, { list: boolean; group: boolean }>> = {};
  for (const family of DEVICE_FACT_FAMILIES) {
    const use = body.families[family];
    if (isRecord(use)) families[family] = { list: use.list === true, group: use.group === true };
  }
  const searchAlso = Array.isArray(body.searchAlso) ? body.searchAlso.filter((field): field is string => typeof field === 'string') : [];
  return { families, searchAlso, limits: { projections, exportProjectionColumns, classAllSort } };
}

function settle(entry: Memory, state: DeviceFactsState): void {
  if (memory !== entry) return; // another user signed in
  entry.state = state;
  for (const listener of [...listeners]) listener();
}

async function read(entry: Memory): Promise<void> {
  // Only the first read is waited for: a second try never holds a list back again.
  const timer = entry.state.waiting ? setTimeout(() => settle(entry, ASKING), FACTS_WAIT_MS) : undefined;
  let answer: DeviceFactsAnswer | null = null;
  try {
    const res = await fetchWithAuth('/devices/query/fields', { skipOrgIdInjection: true });
    if (res.ok) {
      answer = readFactsAnswer(await res.json());
      if (!answer) console.warn('[devices] the answer about device facts could not be read; none are offered');
    } else if (res.status !== 404) {
      console.warn(`[devices] reading the device facts failed (${res.status}); none are offered`);
    }
  } catch (err) {
    console.warn('[devices] reading the device facts failed; none are offered', err);
  }
  clearTimeout(timer);
  settle(entry, answer ? { waiting: false, asking: false, answer } : NONE);
}

/** A read that brought nothing is tried again on another page. */
const triesAgain = ({ state, path }: Memory, now: string): boolean => !state.asking && !state.answer && path !== now;

function ask(userId: string): void {
  const path = window.location.pathname;
  if (memory?.userId === userId) {
    if (!triesAgain(memory, path)) return;
    memory = { userId, path, state: ASKING };
    for (const listener of [...listeners]) listener();
  } else {
    memory = { userId, path, state: WAITING };
  }
  void read(memory);
}

/** Tests: forget the answer. */
export function forgetDeviceFacts(): void {
  memory = null;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const currentMemory = () => memory?.state ?? null;

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** `enabled` false: a list that offers no facts neither asks nor waits. */
export function useDeviceFacts(enabled = true): DeviceFactsState {
  const userId = useAuthStore((s) => s.user?.id);
  const state = useSyncExternalStore(subscribe, currentMemory, () => null);
  // Also when a read begun on an earlier page brought nothing while this one was open.
  const again = memory !== null && memory.userId === userId && triesAgain(memory, window.location.pathname);
  useIsomorphicLayoutEffect(() => {
    if (enabled && userId) ask(userId);
  }, [enabled, userId, again]);
  if (!enabled || !userId) return NONE;
  // Another user's answer, or none asked for yet (this render's effect asks).
  if (!state || memory?.userId !== userId) return WAITING;
  return again ? ASKING : state;
}
