import { afterEach, describe, expect, it, vi } from 'vitest';
import { breezeAiSlot, breezeApiSlots, breezeInstanceSlot, isAiProcess, remoteTicketV3Enabled } from './env';

describe('BREEZE_INSTANCE_SLOT and BREEZE_REMOTE_TICKET_V3 (#13656 W3a1)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    [undefined, null], ['', null], ['  ', null],
    ['api-1', 'api-1'], [' api-12 ', 'api-12'], ['a', 'a'], ['a'.repeat(32), 'a'.repeat(32)],
    // It becomes a URL path segment.
    ['a'.repeat(33), null], ['API-1', null], ['api/1', null], ['..', null], ['-api', null], ['api-', null], ['api 1', null], ['api-1\nx', null],
  ])('slot %j reads as %j', (raw, expected) => {
    vi.stubEnv('BREEZE_INSTANCE_SLOT', raw);
    expect(breezeInstanceSlot()).toBe(expected);
  });

  it.each([
    [undefined, []], ['', []], [' , ', []],
    ['api-1', ['api-1']], ['api-1,api-2', ['api-1', 'api-2']], [' api-1  api-2\n', ['api-1', 'api-2']],
    // 25 characters is what a tunnel host label has room for.
    ['a'.repeat(25), ['a'.repeat(25)]], ['a'.repeat(26), []], ['api-1,API-2,../x', ['api-1']],
  ])('routed slots %j read as %j (W3a2)', (raw, expected) => {
    vi.stubEnv('BREEZE_API_SLOTS', raw);
    expect(breezeApiSlots()).toEqual(expected);
  });

  it.each([[undefined, false], ['', false], ['false', false], ['nope', false], ['true', true], ['1', true]])(
    'V3 minting with %j is %s', (raw, expected) => {
      vi.stubEnv('BREEZE_REMOTE_TICKET_V3', raw);
      expect(remoteTicketV3Enabled()).toBe(expected);
    },
  );
});

describe('BREEZE_AI_SLOT (#13656 W4d)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each<[string | undefined, string | undefined, string | null]>([
    // No slots: there is one process and no AI slot to name.
    [undefined, undefined, null], ['', 'api-2', null], [' , ', 'api-1', null],
    // The first slot by default.
    ['api-1,api-2', undefined, 'api-1'], ['api-1,api-2', '', 'api-1'], ['api-1,api-2', '  ', 'api-1'],
    ['api-2 api-1', undefined, 'api-2'],
    ['api-1,api-2', 'api-2', 'api-2'], ['api-1,api-2', ' api-2 ', 'api-2'],
    // Not a listed slot: boot refuses it (validate.ts); read as the default meanwhile.
    ['api-1,api-2', 'api-3', 'api-1'], ['api-1,api-2', 'API-2', 'api-1'],
  ])('slots %j with BREEZE_AI_SLOT %j: the AI slot is %j', (slots, aiSlot, expected) => {
    vi.stubEnv('BREEZE_API_SLOTS', slots);
    vi.stubEnv('BREEZE_AI_SLOT', aiSlot);
    expect(breezeAiSlot()).toBe(expected);
  });

  it.each<[string | undefined, string | undefined, string | undefined, boolean]>([
    // One process serves AI sessions, as on main.
    [undefined, undefined, undefined, true], [undefined, 'api-2', 'api-1', true],
    ['api-1,api-2', 'api-1', undefined, true], ['api-1,api-2', 'api-2', undefined, false],
    ['api-1,api-2', 'api-2', 'api-2', true], ['api-1,api-2', 'api-1', 'api-2', false],
    // A process without a slot of its own (a worker) is never the AI process.
    ['api-1,api-2', undefined, undefined, false],
  ])('slots %j, this slot %j, BREEZE_AI_SLOT %j: the AI process is %s', (slots, own, aiSlot, expected) => {
    vi.stubEnv('BREEZE_API_SLOTS', slots);
    vi.stubEnv('BREEZE_INSTANCE_SLOT', own);
    vi.stubEnv('BREEZE_AI_SLOT', aiSlot);
    expect(isAiProcess()).toBe(expected);
  });
});
