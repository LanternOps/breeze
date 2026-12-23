import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { endUnusedTunnel } from './unusedTunnel';
import { FakeSocket } from './__tests__/fakeSocket';

const URL = 'wss://api.example.test/api/v1/tunnel-ws/tun-2/ws?ticket=t';

describe('endUnusedTunnel (#14990)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.all = [];
    vi.stubGlobal('WebSocket', FakeSocket);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('opens the tunnel and closes it once the server has taken it up', () => {
    endUnusedTunnel(URL);
    const [socket] = FakeSocket.all;
    expect(socket.url).toBe(URL);
    expect(socket.protocols).toEqual(['binary']);
    socket.open();
    // The server ends nothing for a socket that closes before it is attached.
    expect(socket.close).not.toHaveBeenCalled();
    socket.receive('{"type":"connected","tunnelId":"tun-2"}');
    expect(socket.close).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(socket.close).toHaveBeenCalledTimes(1);
  });

  it('closes an open tunnel that stays silent', () => {
    endUnusedTunnel(URL);
    FakeSocket.all[0].open();
    vi.advanceTimersByTime(3_000);
    expect(FakeSocket.all[0].close).toHaveBeenCalledTimes(1);
  });

  it('gives up on a socket that never opens', () => {
    endUnusedTunnel(URL);
    vi.advanceTimersByTime(9_000);
    expect(FakeSocket.all[0].close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.all[0].close).toHaveBeenCalledTimes(1);
  });

  it('does not throw when the socket cannot be made', () => {
    vi.stubGlobal('WebSocket', class { constructor() { throw new SyntaxError('bad url'); } });
    expect(() => endUnusedTunnel('nonsense')).not.toThrow();
  });
});
