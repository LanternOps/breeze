import { describe, expect, it } from 'vitest';
import { isNeededForRestore, type StoredBackup } from './mssqlNeededBackups';

const MINUTE = 60_000;
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1) + minute * MINUTE);

type Given = Partial<Omit<StoredBackup, 'first' | 'last' | 'time'>> & { first?: number | null; last?: number | null; taken?: number };

function backup(id: string, type: StoredBackup['type'], { first = null, last = null, taken = last ?? 0, ...rest }: Given): StoredBackup {
  return {
    id, type, copyOnly: false, checkpoint: null, base: null, live: false, unsure: false,
    first: first === null ? null : BigInt(first), last: last === null ? null : BigInt(last),
    time: { finishedAt: at(taken), snapshotAt: at(taken) }, ...rest,
  };
}
const full = (id: string, end: number, o: Given = {}) => backup(id, 'full', { checkpoint: String(end), last: end, ...o });
const differential = (id: string, base: number | null, end: number, o: Given = {}) =>
  backup(id, 'differential', { base: base === null ? null : String(base), last: end, ...o });
const log = (id: string, first: number, last: number, o: Given = {}) => backup(id, 'log', { first, last, ...o });
const live = { live: true };

const needed = (backups: StoredBackup[]) => backups.map((b) => b.id).filter((id) => isNeededForRestore(id, backups));

describe('isNeededForRestore', () => {
  it('needs nothing for a full backup, or for backups that have expired', () => {
    expect(needed([full('F1', 10, live)])).toEqual([]);
    expect(needed([full('F1', 10), log('L1', 5, 20), differential('D1', 10, 30)])).toEqual([]);
  });

  it('accepts a log backup that ends exactly where the backup before it ends', () => {
    expect(needed([full('F1', 10), log('L1', 5, 10), log('L2', 10, 20, live)])).toEqual(['F1']);
  });

  it('starts the sequence with the log backup that covers the end of the full backup', () => {
    expect(needed([log('L0', 1, 9), full('F1', 10), log('L1', 9, 15), log('L2', 15, 20, live)])).toEqual(['F1', 'L1']);
  });

  it('keeps the earlier way back while it is not known whether the later one can be used', () => {
    const backups = (state: Given) => [full('F1', 10), log('L1', 5, 20), full('F2', 25, state), log('L2', 20, 30, live)];
    // Either way will do, so neither is needed yet.
    expect(needed(backups({}))).toEqual([]);
    expect(needed(backups({ unsure: true }))).toEqual(['F1', 'L1']);
  });

  it('holds a backup that may still turn out to be usable', () => {
    expect(needed([full('F1', 10, { unsure: true }), differential('D1', 10, 20, live)])).toEqual(['F1']);
  });

  it('goes by the order in time where positions are missing', () => {
    const old = (id: string, type: StoredBackup['type'], taken: number, o: Given = {}) => backup(id, type, { taken, ...o });
    expect(needed([
      old('F0', 'full', 5), old('F1', 'full', 10), old('L1', 'log', 20), old('D1', 'differential', 30), old('L2', 'log', 40), log('L3', 45, 50, live),
    ])).toEqual(['F1', 'L1', 'L2']);
    // Nothing tells what a log backup without positions continues.
    expect(needed([old('F1', 'full', 10), old('L1', 'log', 20), old('L2', 'log', 30, live)])).toEqual([]);
    expect(needed([old('F0', 'full', 5), old('F1', 'full', 10), old('D1', 'differential', 20, live)])).toEqual(['F1']);
    // The agent was updated between the full backup and the logs.
    expect(needed([old('F1', 'full', 10), log('L1', 15, 20), log('L2', 20, 30, live)])).toEqual(['F1', 'L1']);
  });

  it('does not take a full backup that names another position for the base', () => {
    expect(needed([full('F1', 10), full('F2', 20), differential('D1', 15, 30, live)])).toEqual([]);
    expect(needed([full('F1', 10), full('F2', 20), differential('D1', 10, 30, live)])).toEqual(['F1']);
  });

  it('tells the two runs of the log apart after the database was put back to an earlier state', () => {
    // F1 and L1 to L2, then a restore to position 15, and F2 at a position that L2 covers as well.
    const backups = [
      full('F1', 10, { taken: 1 }), log('L1', 5, 14, { taken: 2 }), log('L2', 14, 30, { taken: 3, live: true }), full('F2', 20, { taken: 4, live: true }),
    ];
    expect(needed(backups)).toEqual(['F1', 'L1']);
  });

  it('goes by the positions when a time is that of a slow upload', () => {
    expect(needed([full('F1', 10, { taken: 100 }), log('L1', 5, 20, { taken: 20 }), log('L2', 20, 30, { taken: 30, live: true })])).toEqual(['F1', 'L1']);
  });
});

describe('the rule against a restore that is tried out', () => {
  /** Tries every order of files SQL Server would accept. */
  function canRestore(target: StoredBackup, stored: StoredBackup[]): boolean {
    if (!stored.includes(target)) return false;
    if (target.type === 'full') return true;
    const hasBase = (d: StoredBackup) => stored.some((b) => b.type === 'full' && !b.copyOnly && b.checkpoint === d.base);
    if (target.type === 'differential') return hasBase(target);
    const seen = new Set<bigint>();
    const pending = stored.filter((b) => (b.type === 'full' && !b.copyOnly) || (b.type === 'differential' && hasBase(b))).map((b) => b.last!);
    while (pending.length > 0) {
      const reached = pending.pop()!;
      if (seen.has(reached)) continue;
      seen.add(reached);
      for (const next of stored) {
        if (next.type !== 'log' || next.first! > reached || next.last! < reached) continue;
        if (next === target) return true;
        pending.push(next.last!);
      }
    }
    return false;
  }

  // A small generator with a fixed seed, so that a failure repeats.
  let state = 20261224;
  const random = (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * n);
  };

  function history(): StoredBackup[] {
    const backups: StoredBackup[] = [];
    let position = 10;
    let logEnd = 5;
    let base: number | null = null;
    for (let i = 0; i < 12; i++) {
      position += 2 + random(3);
      const o: Given = { live: random(3) === 0, taken: i };
      const kind = random(6);
      if (kind === 0 || base === null) {
        const copyOnly = base !== null && random(4) === 0;
        backups.push(full(`F${i}`, position, { ...o, copyOnly }));
        if (!copyOnly) base = position;
      } else if (kind <= 2) {
        backups.push(differential(`D${i}`, base, position, o));
      } else {
        backups.push(log(`L${i}`, logEnd, position, o));
        logEnd = position;
      }
    }
    // Some are gone already, and one can have been made by another tool.
    return backups.filter(() => random(7) !== 0);
  }

  it('holds exactly the backups without which one that has not expired cannot be restored', () => {
    let held = 0;
    for (let round = 0; round < 3000; round++) {
      const stored = history();
      for (const candidate of stored) {
        const without = stored.filter((b) => b !== candidate);
        const expected = without.some((b) => b.live && canRestore(b, stored) && !canRestore(b, without));
        if (expected) held++;
        expect(isNeededForRestore(candidate.id, stored), `${candidate.id} in ${stored.map((b) => `${b.id}${b.live ? '*' : ''}`).join(' ')}`).toBe(expected);
      }
    }
    expect(held).toBeGreaterThan(1000);
  });

  it('never takes away a restore, whatever the order in which expired backups go', () => {
    for (let round = 0; round < 1000; round++) {
      let stored = history();
      const restorable = stored.filter((b) => b.live && canRestore(b, stored));
      for (const candidate of stored.filter((b) => !b.live).sort(() => random(3) - 1)) {
        if (!isNeededForRestore(candidate.id, stored)) stored = stored.filter((b) => b !== candidate);
      }
      for (const b of restorable) expect(canRestore(b, stored)).toBe(true);
    }
  });
});
