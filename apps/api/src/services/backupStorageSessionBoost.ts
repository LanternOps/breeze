import type { AdmissionRuntime } from './admission/admissionRuntime';
import { recordStorageRateGrant } from './backupMetrics';
import {
  evaluateStorageSessionBudget, STORAGE_SESSION_OBJECT_BURST, STORAGE_SESSION_OBJECT_FLOOR,
  STORAGE_SESSION_OBJECT_MAX_RATE,
  type StorageSessionBudgetState,
} from './backupStorageSessionBudget';

const DEFAULT_CEILING = 500;
const PROCESS_EXTRA_PER_SECOND = 1600;
// A refused helper returns after 1 to 1.5 seconds (Retry-After plus jitter,
// agent storagesession/control.go). Crediting less than that would hold a
// steady restore below the ceiling.
const BOOST_CREDIT_MS = 1500;

export function storageObjectCeiling(raw?: string): number {
  const value = raw?.trim();
  if (!value) return DEFAULT_CEILING;
  if (!/^[+-]?\d+$/.test(value)) {
    console.warn('BACKUP_STORAGE_SESSION_MAX_OBJECTS_PER_SECOND must be a whole number. Breeze will use 500 objects per second. Set a value from 100 to 1000 to change it.');
    return DEFAULT_CEILING;
  }
  return Math.min(STORAGE_SESSION_OBJECT_MAX_RATE, Math.max(STORAGE_SESSION_OBJECT_FLOOR, Number(value)));
}

// One rolling second per API process. No session reservations. Only credits
// added to a granted bucket count, and no await separates the check and debit.
// A transaction rollback can waste that credit for one second, never the floor.
export class StorageSessionBoost {
  private readonly ceiling: number;
  private readonly grants: { ms: number; amount: number }[] = [];
  private spent = 0;

  constructor(raw?: string, private readonly clock = () => Math.floor(performance.now())) {
    this.ceiling = storageObjectCeiling(raw);
  }

  evaluate(
    state: StorageSessionBudgetState,
    request: { calls: number; objects: number },
    now: Date,
    runtime: Pick<AdmissionRuntime, 'mode' | 'level' | 'healthySinceMs'> | null,
  ) {
    const ms = this.clock();
    while (this.grants.length && this.grants[0]!.ms <= ms - 1000) {
      this.spent -= this.grants.shift()!.amount;
    }
    const floor = STORAGE_SESSION_OBJECT_FLOOR;
    const elapsed = Math.max(0, now.getTime() - state.rateRefilledAt.getTime());
    // Keep all floor time, but only the last BOOST_CREDIT_MS of uninterrupted
    // health can earn extra. Idle sessions cannot bank a long interval of boost.
    const healthyMs = runtime?.level === 0 && runtime.mode !== 'off' && runtime.healthySinceMs != null
      ? Math.max(0, Math.min(BOOST_CREDIT_MS, elapsed, now.getTime() - runtime.healthySinceMs))
      : 0;
    const room = STORAGE_SESSION_OBJECT_BURST - state.rateObjectsAvailable - elapsed * floor / 1000;
    const extra = Math.max(0, Math.min(
      room,
      PROCESS_EXTRA_PER_SECOND - this.spent,
      healthyMs * (this.ceiling - floor) / 1000,
    ));
    // Express even a partial grant as one rate for both refill and Retry-After.
    const rate = elapsed > 0 ? floor + extra * 1000 / elapsed : floor;
    const decision = evaluateStorageSessionBudget(state, request, now, rate);
    if (decision.kind === 'granted') {
      if (extra > 0) {
        const last = this.grants.at(-1);
        if (last?.ms === ms) last.amount += extra;
        else this.grants.push({ ms, amount: extra });
        this.spent += extra;
      }
      recordStorageRateGrant(extra > 0 ? 'boosted' : 'floor');
    }
    return decision;
  }
}

export const storageSessionBoost = new StorageSessionBoost(process.env.BACKUP_STORAGE_SESSION_MAX_OBJECTS_PER_SECOND);
