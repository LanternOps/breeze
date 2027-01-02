import { describe, expect, it } from 'vitest';
import { betterAhead, type ServerAhead } from './serverAhead';

const known: ServerAhead = { ahead: 0, doubted: null };
const SLOW = 8_000;
const FAST = 200;

describe('betterAhead', () => {
  it('takes the first and every larger measurement, and keeps what it knows without one', () => {
    expect(betterAhead({ ahead: null, doubted: null }, -8_000, SLOW).ahead).toBe(-8_000);
    expect(betterAhead(known, 3_000, SLOW).ahead).toBe(3_000);
    expect(betterAhead(known, null, FAST)).toBe(known);
  });

  it('a slow answer is no clock that was set anew', () => {
    expect(betterAhead(known, -8_000, SLOW).ahead).toBe(0);
  });

  it('a clock that was set anew: believed from a fast answer, or from two slow ones that agree', () => {
    expect(betterAhead(known, -600_000, FAST).ahead).toBe(-600_000);
    const once = betterAhead(known, -600_000, SLOW);
    expect(once.ahead).toBe(0);
    expect(betterAhead(once, -599_500, SLOW).ahead).toBe(-599_500);
    expect(betterAhead(once, -607_000, SLOW).ahead).toBe(0);
  });

  it('an answer between the two that says nothing new ends the doubt', () => {
    const once = betterAhead(known, -8_000, SLOW);
    expect(betterAhead(betterAhead(once, -500, FAST), -8_000, SLOW).ahead).toBe(0);
  });
});
