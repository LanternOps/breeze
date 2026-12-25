import { describe, expect, it } from 'vitest';
import { desktopCommandResultSchema } from './agentWs';

// The agent reports sound being switched on or off as its own
// `desk-audio-<session>-<segment>-<n>` result. `result` is `.strict()`, so the
// event and the block must both be declared or the report is dropped.
describe('desktopCommandResultSchema accepts a sound report', () => {
  const SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const SEGMENT = 'ab'.repeat(16);
  const parses = (audio: unknown) => desktopCommandResultSchema.safeParse({
    type: 'command_result',
    commandId: `desk-audio-${SESSION}-${SEGMENT}-1`,
    status: 'completed',
    result: { sessionId: SESSION, event: 'session_audio', audio },
  }).success;

  it('accepts the shape the agent sends', () => {
    expect(parses({ segmentId: SEGMENT, n: 1, enabled: true })).toBe(true);
  });

  it('applies the block\'s own limits', () => {
    expect(parses({ segmentId: SEGMENT, n: 0, enabled: true })).toBe(false);
    expect(parses({ segmentId: SEGMENT, n: 1, enabled: true, note: 'x' })).toBe(false);
  });
});
