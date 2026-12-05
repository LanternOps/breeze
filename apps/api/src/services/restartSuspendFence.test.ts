import { describe, expect, it } from 'vitest';
import { payloadCarriesRestartSuspendKey } from './restartSuspendFence';

// #12321 — the agent reads the BitLocker-suspend request as a top-level payload
// key. Until the server-side rules exist, no command may carry it, whatever its
// value: a `false` or `null` today is a `true` one edit later.
describe('payloadCarriesRestartSuspendKey', () => {
  it.each([
    ['true', { suspendBitLocker: true }],
    ['false', { suspendBitLocker: false }],
    ['null', { suspendBitLocker: null }],
    ['a string', { suspendBitLocker: 'yes' }],
    ['beside other keys', { delay: 0, suspendBitLocker: true }],
    // Go's struct decoding (encoding/json) matches field names without regard
    // to case and folds U+017F (long s) to "s" and U+212A (Kelvin sign) to "k",
    // so every spelling an agent could read as the key is refused.
    ['a differently cased key', { SuspendBitLocker: true }],
    ['an upper-case key', { SUSPENDBITLOCKER: true }],
    ['a lower-case key', { suspendbitlocker: true }],
    ['a long s (U+017F)', { '\u017FuspendBitLocker': true }],
    ['a Kelvin sign (U+212A)', { 'suspendBitLoc\u212Aer': true }],
  ])('flags a payload whose top level carries the key (%s)', (_label, payload) => {
    expect(payloadCarriesRestartSuspendKey(payload)).toBe(true);
  });

  it.each([
    ['an empty object', {}],
    ['an ordinary restart payload', { delay: 5, source: 'mobile' }],
    ['undefined', undefined],
    ['null', null],
    ['an array', [{ suspendBitLocker: true }]],
    ['a string', 'suspendBitLocker'],
    // The agent reads only the top level; a script run's nested parameters
    // never reach a restart handler.
    ['a nested object', { parameters: { suspendBitLocker: true } }],
    ['a longer key', { suspendBitLockers: true }],
    ['a separated key', { suspend_bitlocker: true }],
  ])('passes a payload without the top-level key (%s)', (_label, payload) => {
    expect(payloadCarriesRestartSuspendKey(payload)).toBe(false);
  });

  it('flags the key on an object with no prototype (as parsed JSON can be built)', () => {
    const payload = Object.create(null) as Record<string, unknown>;
    payload.suspendBitLocker = true;
    expect(payloadCarriesRestartSuspendKey(payload)).toBe(true);
  });
});
