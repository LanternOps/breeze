import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/agentCommandAwait', () => ({
  sendCommandToAgentAwaitResult: vi.fn(),
}));

import { parseLiveSessionsStdout } from './sessions';

describe('live sessions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('parses and validates agent stdout', () => {
    const stdout = JSON.stringify({
      sessions: [
        { sessionId: 3, username: 'alice', state: 'active', type: 'rdp', helperConnected: true, idleMinutes: 7 },
        { sessionId: 1, username: 'bob', state: 'disconnected', type: 'rdp', helperConnected: false },
      ],
    });
    const sessions = parseLiveSessionsStdout(stdout);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!).toEqual({ sessionId: 3, username: 'alice', state: 'active', type: 'rdp', helperConnected: true, idleMinutes: 7, signInScreen: false });
    expect(sessions[1]!.idleMinutes).toBeNull();
  });

  // #13072: agents list the console at the Windows sign-in screen with an
  // empty username and signInScreen:true. The parser must keep the item and
  // the flag (a plain z.object would strip the unknown key), and an agent that
  // predates the field must read as signInScreen:false.
  it('keeps the sign-in screen console item and its signInScreen flag', () => {
    const stdout = JSON.stringify({
      sessions: [
        { sessionId: 1, username: '', state: 'connected', type: 'console', helperConnected: false, signInScreen: true },
      ],
    });
    expect(parseLiveSessionsStdout(stdout)).toEqual([
      { sessionId: 1, username: '', state: 'connected', type: 'console', helperConnected: false, idleMinutes: null, signInScreen: true },
    ]);
  });

  it('defaults signInScreen to false for agents that do not send it', () => {
    const stdout = JSON.stringify({ sessions: [{ sessionId: 2, username: 'ok', state: 'active', type: 'console' }] });
    expect(parseLiveSessionsStdout(stdout)[0]!.signInScreen).toBe(false);
  });

  it('drops an entry whose signInScreen is not a boolean instead of failing the request', () => {
    const stdout = JSON.stringify({
      sessions: [
        { sessionId: 1, username: '', state: 'connected', type: 'console', signInScreen: 'yes' },
        { sessionId: 2, username: 'ok', state: 'active', type: 'console' },
      ],
    });
    const sessions = parseLiveSessionsStdout(stdout);
    expect(sessions.map((s) => s.sessionId)).toEqual([2]);
  });

  it('drops malformed entries instead of failing the request', () => {
    const stdout = JSON.stringify({ sessions: [{ sessionId: 99999999, username: 'x' }, { sessionId: 2, username: 'ok', state: 'active', type: 'console' }] });
    const sessions = parseLiveSessionsStdout(stdout);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.sessionId).toBe(2);
  });

  it('returns [] on unparseable stdout', () => {
    expect(parseLiveSessionsStdout('not-json')).toEqual([]);
    expect(parseLiveSessionsStdout(undefined)).toEqual([]);
  });
});
