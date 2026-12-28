import { describe, expect, it } from 'vitest';
import { DRAIN_RECONNECT_WITHIN_MS } from './apiProcessDrain';
import {
  CONTINUOUS_HOLD_LIMIT_MS,
  DEFAULT_MAX_HOLD_MS,
  RESUME_DWELL_MS,
  TAKER_VIEW_MAX_AGE_MS,
  TakerPacer,
  shutdownHintRate,
  summarizePeers,
  takerRate,
  type PeerLoad,
  type TakerSummary,
} from './apiProcessDrainPacing';

const peer = (slot: string, status: string | null, level: number | null, instanceId = `${slot}-id`): PeerLoad =>
  ({ instanceId, slot, status, level });

const clear = (n = 1): TakerSummary => summarizePeers(Array.from({ length: n }, (_, i) => peer(`api-${i + 2}`, 'ok', 0)));

describe('constants', () => {
  it('the resume dwell is the redial window the drain frame gives the agents', () => {
    expect(RESUME_DWELL_MS).toBe(DRAIN_RECONNECT_WITHIN_MS);
  });
});

describe('summarizePeers', () => {
  it('counts serving peers by slot, the worst record of a slot winning, and the peers that are withdrawn', () => {
    const summary = summarizePeers([
      peer('api-2', 'ok', 0, 'new'),
      // A predecessor in the same slot whose key has not expired yet: one taker, its worse level.
      peer('api-2', 'ok', 2, 'old'),
      peer('api-3', 'ok', null),
      peer('api-4', 'draining', 0),
      peer('api-5', 'starting', 0),
      peer('api-6', null, 0),
    ]);
    expect(summary.takers).toEqual([{ slot: 'api-2', level: 2 }, { slot: 'api-3', level: null }]);
    expect(summary.withdrawn).toBe(1);
  });

  it('counts a peer that is shutting down as withdrawn: it closes its sockets onto the same takers', () => {
    const summary = summarizePeers([peer('api-2', 'ok', 0), peer('api-3', 'shutting-down', 0), peer('api-4', 'draining', 0)]);
    expect(summary.withdrawn).toBe(2);
    expect(takerRate(summary, 10, 20)).toBeCloseTo(5 / 3);
  });

  it('an unknown level in a slot wins over any known one', () => {
    expect(summarizePeers([peer('api-2', 'ok', 3, 'a'), peer('api-2', 'ok', null, 'b')]).takers).toEqual([{ slot: 'api-2', level: null }]);
  });
});

describe('takerRate', () => {
  it('is half of what the live takers admit at level 0, shared by every process that is withdrawn, never above the configured rate', () => {
    expect(takerRate(clear(2), 10, 20)).toBe(10);
    expect(takerRate(clear(1), 10, 20)).toBe(5); // one of two survivors is gone: half the configured rate
    expect(takerRate({ takers: clear(2).takers, withdrawn: 1 }, 10, 20)).toBe(5); // another drain sends to the same takers
    expect(takerRate(clear(4), 10, 10)).toBe(10); // more live takers than configured never speeds it up
  });
});

describe('shutdownHintRate', () => {
  it('sizes for the weakest taker; an unknown level counts as level 3; no view or no taker is null (the caller keeps the configured hint)', () => {
    expect(shutdownHintRate(clear(2), 10)).toBe(10);
    expect(shutdownHintRate(summarizePeers([peer('api-2', 'ok', 0), peer('api-3', 'ok', 1)]), 10)).toBe(5);
    expect(shutdownHintRate(summarizePeers([peer('api-2', 'ok', 0), peer('api-3', 'ok', null)]), 10)).toBeCloseTo(0.5);
    expect(shutdownHintRate(summarizePeers([]), 10)).toBeNull();
    expect(shutdownHintRate(summarizePeers([peer('api-2', 'draining', 0)]), 10)).toBeNull();
    expect(shutdownHintRate(null, 10)).toBeNull();
  });
});

describe('TakerPacer', () => {
  const pacer = (opts: Partial<{ maxHoldMs: number }> = {}) => new TakerPacer({ maxHoldMs: opts.maxHoldMs ?? DEFAULT_MAX_HOLD_MS }, 0);

  it('holds until it has seen the takers clear for the dwell, then lets closes go', () => {
    const p = pacer();
    expect(p.step(0)).toMatchObject({ hold: true, reason: 'registry_unreadable' });
    p.noteRead(0, clear());
    expect(p.step(1_000)).toMatchObject({ hold: true, reason: 'resume_dwell' });
    for (let t = 1_000; t < RESUME_DWELL_MS; t += 1_000) {
      p.noteRead(t, clear());
      expect(p.step(t), `at ${t}`).toMatchObject({ hold: true, reason: 'resume_dwell' });
    }
    p.noteRead(RESUME_DWELL_MS, clear());
    expect(p.step(RESUME_DWELL_MS)).toMatchObject({ hold: false, reason: null });
  });

  it('measures the dwell between clear reads, not by the clock: sparse reads do not shorten it', () => {
    const p = pacer();
    p.noteRead(0, clear());
    p.noteRead(6_000, clear());
    // The clock is past the dwell and the last read is still current, but the
    // reads have only spanned 6 s of clear.
    expect(p.step(RESUME_DWELL_MS + 500)).toMatchObject({ hold: true, reason: 'resume_dwell' });
    p.noteRead(RESUME_DWELL_MS, clear());
    expect(p.step(RESUME_DWELL_MS + 500)).toMatchObject({ hold: false, reason: null });
  });

  it('holds while any taker is above level 0, and resumes only after a full dwell of clear reads (hysteresis)', () => {
    const p = pacer();
    p.noteRead(0, clear());
    p.noteRead(RESUME_DWELL_MS, clear());
    expect(p.step(RESUME_DWELL_MS).hold).toBe(false);

    for (const level of [1, 2, 3]) {
      p.noteRead(20_000, summarizePeers([peer('api-2', 'ok', 0), peer('api-3', 'ok', level)]));
      expect(p.step(20_000), `level ${level}`).toMatchObject({ hold: true, reason: 'takers_overloaded' });
    }
    // One clear read inside a hold does not resume, nor does a later level-1 read after it.
    p.noteRead(21_000, clear(2));
    expect(p.step(21_000)).toMatchObject({ hold: true, reason: 'resume_dwell' });
    p.noteRead(22_000, summarizePeers([peer('api-2', 'ok', 1), peer('api-3', 'ok', 0)]));
    expect(p.step(22_000)).toMatchObject({ hold: true, reason: 'takers_overloaded' });
    p.noteRead(23_000, clear(2));
    p.noteRead(23_000 + RESUME_DWELL_MS - 1, clear(2));
    expect(p.step(23_000 + RESUME_DWELL_MS - 1).hold).toBe(true);
    p.noteRead(23_000 + RESUME_DWELL_MS, clear(2));
    expect(p.step(23_000 + RESUME_DWELL_MS).hold).toBe(false);
  });

  it('holds on a taker with no load record (stale or expired) and on no taker at all', () => {
    const p = pacer();
    p.noteRead(0, summarizePeers([peer('api-2', 'ok', 0), peer('api-3', 'ok', null)]));
    expect(p.step(0)).toMatchObject({ hold: true, reason: 'taker_load_unknown' });
    p.noteRead(1_000, summarizePeers([peer('api-2', 'draining', 0)]));
    expect(p.step(1_000)).toMatchObject({ hold: true, reason: 'no_taker' });
  });

  it('with ignoreUnknownLoad, a taker with no load record does not hold; a known level above 0 and no taker still do', () => {
    const p = new TakerPacer({ maxHoldMs: DEFAULT_MAX_HOLD_MS, ignoreUnknownLoad: true }, 0);
    const unknown = summarizePeers([peer('api-2', 'ok', 0), peer('api-3', 'ok', null)]);
    for (let t = 0; t <= RESUME_DWELL_MS; t += 1_000) p.noteRead(t, unknown);
    expect(p.step(RESUME_DWELL_MS)).toMatchObject({ hold: false, reason: null });
    p.noteRead(RESUME_DWELL_MS + 1_000, summarizePeers([peer('api-2', 'ok', 1), peer('api-3', 'ok', null)]));
    expect(p.step(RESUME_DWELL_MS + 1_000)).toMatchObject({ hold: true, reason: 'takers_overloaded' });
    p.noteRead(RESUME_DWELL_MS + 2_000, summarizePeers([]));
    expect(p.step(RESUME_DWELL_MS + 2_000)).toMatchObject({ hold: true, reason: 'no_taker' });
  });

  it('a crashed peer stops blocking once it leaves the live listing: the remaining clear takers resume after the dwell', () => {
    const p = pacer();
    p.noteRead(0, summarizePeers([peer('api-2', 'ok', 0), peer('api-3', 'ok', null)]));
    expect(p.step(0).reason).toBe('taker_load_unknown');
    // Its owner key expired: the listing no longer has it.
    for (let t = 1_000; t <= 1_000 + RESUME_DWELL_MS; t += 1_000) p.noteRead(t, summarizePeers([peer('api-2', 'ok', 0)]));
    expect(p.step(1_000 + RESUME_DWELL_MS)).toMatchObject({ hold: false });
  });

  it('a failed read holds and restarts the dwell; a read older than the view limit holds even if it was clear', () => {
    const p = pacer();
    p.noteRead(0, clear());
    p.noteRead(RESUME_DWELL_MS, clear());
    expect(p.step(RESUME_DWELL_MS).hold).toBe(false);
    p.noteRead(11_000, null);
    expect(p.step(11_000)).toMatchObject({ hold: true, reason: 'registry_unreadable' });
    p.noteRead(12_000, clear());
    expect(p.step(12_000)).toMatchObject({ hold: true, reason: 'resume_dwell' });

    const q = pacer();
    q.noteRead(0, clear());
    q.noteRead(RESUME_DWELL_MS, clear());
    expect(q.step(RESUME_DWELL_MS + TAKER_VIEW_MAX_AGE_MS).hold).toBe(false);
    expect(q.step(RESUME_DWELL_MS + TAKER_VIEW_MAX_AGE_MS + 1)).toMatchObject({ hold: true, reason: 'registry_unreadable' });
  });

  it('ignores a read that went back in time', () => {
    const p = pacer();
    p.noteRead(0, clear());
    p.noteRead(RESUME_DWELL_MS, clear());
    p.noteRead(5_000, summarizePeers([peer('api-2', 'ok', 3)]));
    expect(p.step(RESUME_DWELL_MS).hold).toBe(false);
  });

  it('accounts held time and reports the continuous limit', () => {
    const p = pacer({ maxHoldMs: 10 * CONTINUOUS_HOLD_LIMIT_MS });
    let verdict = p.step(0);
    for (let t = 1_000; t <= CONTINUOUS_HOLD_LIMIT_MS; t += 1_000) {
      p.noteRead(t, summarizePeers([peer('api-2', 'ok', 2)]));
      verdict = p.step(t);
      if (t < CONTINUOUS_HOLD_LIMIT_MS) expect(verdict.limit, `at ${t}`).toBeNull();
    }
    expect(verdict).toMatchObject({ hold: true, heldMs: CONTINUOUS_HOLD_LIMIT_MS, limit: 'continuous' });
  });

  it('accounts held time across holds and reports the cumulative bound', () => {
    const p = pacer({ maxHoldMs: 30_000 });
    let t = 0;
    let verdict = p.step(t);
    // Alternate: ~11 s held (overloaded, then the dwell), then a clear stretch, until the bound.
    for (let round = 0; round < 10 && verdict.limit === null; round++) {
      t += 1_000; p.noteRead(t, summarizePeers([peer('api-2', 'ok', 1)])); verdict = p.step(t);
      for (let i = 0; i <= RESUME_DWELL_MS / 1_000 && verdict.limit === null; i++) {
        t += 1_000; p.noteRead(t, clear()); verdict = p.step(t);
      }
      for (let i = 0; i < 5 && verdict.limit === null; i++) { t += 1_000; p.noteRead(t, clear()); verdict = p.step(t); }
    }
    expect(verdict).toMatchObject({ hold: true, limit: 'cumulative' });
    expect(verdict.heldMs).toBeGreaterThanOrEqual(30_000);
    expect(verdict.heldMs).toBeLessThan(31_000);
  });

  it('a pacer whose bound is below the continuous limit stops at the bound', () => {
    const p = pacer({ maxHoldMs: 5_000 });
    let verdict = p.step(0);
    for (let t = 1_000; t <= 5_000; t += 1_000) verdict = p.step(t);
    expect(verdict).toMatchObject({ hold: true, reason: 'registry_unreadable', limit: 'cumulative', heldMs: 5_000 });
  });
});
