import { afterEach, describe, expect, it, vi } from 'vitest';
import { breezeApiSlots, breezeInstanceSlot, remoteTicketV3Enabled } from './env';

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
