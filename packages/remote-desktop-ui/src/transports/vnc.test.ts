import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { connectVnc, type VncDeps } from './vnc';
import { ENGLISH } from '../strings/types';

// Mock the noVNC wrapper. RFB is a constructor that records listeners.
vi.mock('../novnc', () => {
  return {
    RFB: vi.fn(function (this: any, container: HTMLElement, wsUrl: string, opts: unknown) {
      this._listeners = {} as Record<string, Array<(e: any) => void>>;
      this._container = container;
      this._wsUrl = wsUrl;
      this._opts = opts;
      this.scaleViewport = true;
      this.resizeSession = false;
      this.showDotCursor = true;
      this.addEventListener = (ev: string, cb: (e: any) => void) => {
        (this._listeners[ev] ||= []).push(cb);
      };
      this.removeEventListener = vi.fn();
      this.sendCredentials = vi.fn();
      this.disconnect = vi.fn();
      this.clipboardPasteFrom = vi.fn();
      this.sendKey = vi.fn();
      this.viewOnly = false;
      this.clipViewport = false;
      this.toBlob = vi.fn((cb: (b: Blob | null) => void) => cb(new Blob(['png'], { type: 'image/png' })));
    }),
  };
});

// The tunnel socket is opened by connectVnc and handed to RFB as its channel,
// so the close code is observable. Listeners only: noVNC owns on* handlers.
class MockWebSocket {
  static instances: MockWebSocket[] = [];
  url: string;
  protocols: unknown;
  binaryType = 'blob';
  listeners: Record<string, Array<(e: any) => void>> = {};
  constructor(url: string, protocols?: unknown) {
    this.url = url;
    this.protocols = protocols;
    MockWebSocket.instances.push(this);
  }
  addEventListener(ev: string, cb: (e: any) => void) { (this.listeners[ev] ||= []).push(cb); }
  removeEventListener() {}
  close() {}
  fireClose(code: number, reason = '') {
    for (const cb of this.listeners.close ?? []) cb({ code, reason });
  }
}

function makeDeps(overrides: Partial<VncDeps> = {}): VncDeps {
  return {
    strings: ENGLISH,
    container: document.createElement('div'),
    onStatus: vi.fn(),
    onError: vi.fn(),
    onCredentialsRequired: vi.fn(),
    onAgentMoved: vi.fn(),
    onCredentialsRejected: vi.fn(),
    ...overrides,
  };
}

async function fireEvent(rfb: any, ev: string, detail?: unknown) {
  const cbs = rfb._listeners[ev] || [];
  for (const cb of cbs) cb({ detail });
}

describe('connectVnc', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('opens the tunnel socket with the binary subprotocol and hands it to RFB as the channel', async () => {
    await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, makeDeps());
    const { RFB } = await import('../novnc');
    const rfb = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockWebSocket.instances[0].url).toBe('wss://api/x');
    expect(MockWebSocket.instances[0].protocols).toEqual(['binary']);
    expect(rfb._wsUrl).toBe(MockWebSocket.instances[0]);
  });

  it('closes that socket when RFB cannot be constructed', async () => {
    const { RFB } = await import('../novnc');
    vi.mocked(RFB as unknown as () => unknown).mockImplementationOnce(() => { throw new Error('no canvas'); });
    const close = vi.spyOn(MockWebSocket.prototype, 'close');
    await expect(connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, makeDeps())).rejects.toThrow('no canvas');
    expect(close).toHaveBeenCalledTimes(1);
    close.mockRestore();
  });

  describe('agent moved (close 4043)', () => {
    async function setup() {
      const deps = makeDeps();
      await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, deps);
      const { RFB } = await import('../novnc');
      const rfb = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;
      return { deps, rfb, ws: MockWebSocket.instances[0] };
    }

    it('calls onAgentMoved once and neither reconnects (disconnected) nor reports an error', async () => {
      const { deps, rfb, ws } = await setup();
      ws.fireClose(4043, 'agent_moved');
      await fireEvent(rfb, 'disconnect', { clean: true });
      expect(deps.onAgentMoved).toHaveBeenCalledTimes(1);
      expect(deps.onStatus).not.toHaveBeenCalledWith('disconnected');
      expect(deps.onStatus).not.toHaveBeenCalledWith('error');
      expect(deps.onError).not.toHaveBeenCalled();
    });

    it('also holds when noVNC reports the close as unclean (still connecting)', async () => {
      const { deps, rfb, ws } = await setup();
      ws.fireClose(4043, 'agent_moved');
      await fireEvent(rfb, 'disconnect', { clean: false });
      expect(deps.onAgentMoved).toHaveBeenCalledTimes(1);
      expect(deps.onStatus).not.toHaveBeenCalledWith('error');
      expect(deps.onError).not.toHaveBeenCalled();
    });

    it('keeps today\'s ending for any other close code (clean -> disconnected, unclean -> error)', async () => {
      const a = await setup();
      a.ws.fireClose(1006);
      await fireEvent(a.rfb, 'disconnect', { clean: true });
      expect(a.deps.onStatus).toHaveBeenCalledWith('disconnected');
      expect(a.deps.onAgentMoved).not.toHaveBeenCalled();

      MockWebSocket.instances = [];
      vi.clearAllMocks();
      const b = await setup();
      b.ws.fireClose(4042);
      await fireEvent(b.rfb, 'disconnect', { clean: false });
      expect(b.deps.onStatus).toHaveBeenCalledWith('error');
      expect(b.deps.onError).toHaveBeenCalledWith(expect.stringMatching(/lost/i));
      expect(b.deps.onAgentMoved).not.toHaveBeenCalled();
    });
  });

  it('returns a TransportSession with kind=vnc and clipboardChannel capability', async () => {
    const deps = makeDeps();
    const session = await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, deps);
    expect(session.kind).toBe('vnc');
    expect(session.capabilities.clipboardChannel).toBe(true);
    expect(session.capabilities.monitors).toBe(false);
    expect(session.capabilities.bitrateControl).toBe(false);
    expect(session.vncContainer).toBe(deps.container);
  });

  it('fires onStatus("connecting") synchronously and onStatus("connected") when RFB connects', async () => {
    const deps = makeDeps();
    await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, deps);
    expect(deps.onStatus).toHaveBeenCalledWith('connecting');

    const { RFB } = await import('../novnc');
    const rfb = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;
    await fireEvent(rfb, 'connect');
    expect(deps.onStatus).toHaveBeenCalledWith('connected');
  });

  it('fires onStatus("disconnected") on clean disconnect and onStatus("error") + onError on unclean', async () => {
    const deps = makeDeps();
    await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, deps);
    const { RFB } = await import('../novnc');
    const rfb = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;

    await fireEvent(rfb, 'disconnect', { clean: true });
    expect(deps.onStatus).toHaveBeenCalledWith('disconnected');

    // Reset for unclean case with a new instance
    vi.clearAllMocks();
    const deps2 = makeDeps();
    await connectVnc({ tunnelId: 't2', wsUrl: 'wss://api/x' }, deps2);
    const rfb2 = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;
    await fireEvent(rfb2, 'disconnect', { clean: false });
    expect(deps2.onStatus).toHaveBeenCalledWith('error');
    expect(deps2.onError).toHaveBeenCalledWith(expect.stringMatching(/lost/i));
  });

  it('invokes onCredentialsRequired with requiresUsername=true for ARD (type 30) auth', async () => {
    const deps = makeDeps();
    await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, deps);
    const { RFB } = await import('../novnc');
    const rfb = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;

    await fireEvent(rfb, 'credentialsrequired', { types: ['username', 'password'] });
    expect(deps.onCredentialsRequired).toHaveBeenCalledWith(true, expect.any(Function));
  });

  it('invokes onCredentialsRequired with requiresUsername=false for plain VNC auth', async () => {
    const deps = makeDeps();
    await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, deps);
    const { RFB } = await import('../novnc');
    const rfb = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;

    await fireEvent(rfb, 'credentialsrequired', { types: ['password'] });
    expect(deps.onCredentialsRequired).toHaveBeenCalledWith(false, expect.any(Function));
  });

  it('credentials submit callback routes to rfb.sendCredentials', async () => {
    const deps = makeDeps();
    await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, deps);
    const { RFB } = await import('../novnc');
    const rfb = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;

    await fireEvent(rfb, 'credentialsrequired', { types: ['username', 'password'] });
    const [, submit] = (deps.onCredentialsRequired as unknown as { mock: { calls: any[][] } }).mock.calls[0];
    submit({ username: 'olive', password: 'secret' });
    expect(rfb.sendCredentials).toHaveBeenCalledWith({ username: 'olive', password: 'secret' });
  });

  describe('a refused name or password (#15022)', () => {
    async function setup(submit: boolean) {
      const deps = makeDeps();
      await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, deps);
      const { RFB } = await import('../novnc');
      const rfb = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;
      if (submit) {
        await fireEvent(rfb, 'credentialsrequired', { types: ['username', 'password'] });
        vi.mocked(deps.onCredentialsRequired).mock.calls[0][1]({ username: 'olive', password: 'wrong' });
      }
      return { deps, rfb };
    }

    it('reports it once, as itself and not as an error or a lost connection', async () => {
      const { deps, rfb } = await setup(true);
      await fireEvent(rfb, 'securityfailure', { status: 1, reason: 'Authentication failed' });
      // noVNC drops the connection right after.
      await fireEvent(rfb, 'disconnect', { clean: false });
      expect(deps.onCredentialsRejected).toHaveBeenCalledTimes(1);
      expect(deps.onError).not.toHaveBeenCalled();
      expect(deps.onStatus).not.toHaveBeenCalledWith('error');
      expect(deps.onStatus).not.toHaveBeenCalledWith('disconnected');
    });

    it.each([[false, 1], [true, 2]])('submitted %s, status %i: still a security error', async (submit, status) => {
      const { deps, rfb } = await setup(submit);
      await fireEvent(rfb, 'securityfailure', { status });
      expect(deps.onCredentialsRejected).not.toHaveBeenCalled();
      expect(deps.onStatus).toHaveBeenCalledWith('error');
      expect(deps.onError).toHaveBeenCalledTimes(1);
    });
  });

  it('fires onError with sanitised fallback when server reason is unknown', async () => {
    const deps = makeDeps();
    await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, deps);
    const { RFB } = await import('../novnc');
    const rfb = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;

    await fireEvent(rfb, 'securityfailure', { status: 1, reason: 'wrong password' });
    expect(deps.onError).toHaveBeenCalledWith(expect.stringMatching(/connection refused by remote/));
    expect(deps.onError).toHaveBeenCalledWith(expect.not.stringMatching(/wrong password/));
    expect(deps.onStatus).toHaveBeenCalledWith('error');
  });

  it('wires the clipboard under the policy reported with the tunnel, and detaches it on close', async () => {
    const container = document.createElement('div');
    const deps = makeDeps({
      strings: ENGLISH,
      container,
      clipboard: { readLocalText: vi.fn(), writeLocalText: vi.fn(), hasFocus: () => true },
    });
    const session = await connectVnc({
      tunnelId: 't1', wsUrl: 'wss://api/x', clipboard: { hostToViewer: true, viewerToHost: true },
    }, deps);
    const { RFB } = await import('../novnc');
    const rfb = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;
    expect(rfb._listeners.clipboard).toHaveLength(1);
    expect(session.clipboard?.state.policy).toEqual({ hostToViewer: true, viewerToHost: true });
    session.close();
    expect(rfb.removeEventListener).toHaveBeenCalledWith('clipboard', expect.any(Function));
  });

  it('keeps the clipboard off when the tunnel came with no policy', async () => {
    const deps = makeDeps({
      clipboard: { readLocalText: vi.fn(), writeLocalText: vi.fn(), hasFocus: () => true },
    });
    const session = await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, deps);
    expect(session.clipboard?.state.policy).toBeNull();
  });

  it('session.close() calls rfb.disconnect idempotently', async () => {
    const session = await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, makeDeps());
    const { RFB } = await import('../novnc');
    const rfb = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;

    session.close();
    session.close(); // must not throw
    expect(rfb.disconnect).toHaveBeenCalled();
  });

  it('does not include raw server reason text in the error', async () => {
    const seen: string[] = [];
    const deps = makeDeps({
      onError: (msg: string) => seen.push(msg),
    });
    await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, deps);
    const { RFB } = await import('../novnc');
    const rfb = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;

    await fireEvent(rfb, 'securityfailure', {
      status: 1,
      reason: '<script>alert(1)</script>',
    });
    expect(seen.some((m) => m.includes('<script>'))).toBe(false);
  });

  it.each([
    ['authentication failed', 'authentication failed'],
    ['Authentication failed.', 'authentication failed.'],
    ['too many attempts', 'too many attempts'],
    ['unsupported security type', 'unsupported security type'],
    ['unsupported protocol version', 'unsupported protocol version'],
    ['<script>alert(1)</script>', 'connection refused by remote'],
    ['unknown reason', 'connection refused by remote'],
    ['', 'connection refused by remote'],
  ])('sanitises VNC reason "%s" → "%s"', async (input, expected) => {
    const seen: string[] = [];
    const deps = makeDeps({
      onError: (msg: string) => seen.push(msg),
    });
    await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, deps);
    const { RFB } = await import('../novnc');
    const rfb = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;

    await fireEvent(rfb, 'securityfailure', { status: 1, reason: input });
    expect(seen.join('\n')).toContain(expected);
    // Verify XSS attempt does not leak through
    if (input.includes('<script>')) {
      expect(seen.join('\n')).not.toContain('<script>');
    }
  });

  describe('W05 convenience (#8241)', () => {
    async function connected() {
      const session = await connectVnc({ tunnelId: 't1', wsUrl: 'wss://api/x' }, makeDeps());
      const { RFB } = await import('../novnc');
      const rfb = (RFB as unknown as { mock: { results: Array<{ value: any }> } }).mock.results[0].value;
      return { session, rfb };
    }

    it('view-only maps onto noVNC viewOnly (noVNC releases its held keys when it ungrabs)', async () => {
      const { session, rfb } = await connected();
      session.setViewOnly(true);
      expect(rfb.viewOnly).toBe(true);
      session.setViewOnly(false);
      expect(rfb.viewOnly).toBe(false);
    });

    it('100% turns viewport scaling and clipping off so the noVNC screen scrolls; Fit turns scaling back on', async () => {
      const { session, rfb } = await connected();
      session.setScaling('actual');
      expect(rfb.scaleViewport).toBe(false);
      expect(rfb.clipViewport).toBe(false);
      session.setScaling('fit');
      expect(rfb.scaleViewport).toBe(true);
    });

    it('leaves resizeSession alone in both modes (full-res Retina frames choke WKWebView)', async () => {
      const { session, rfb } = await connected();
      const before = rfb.resizeSession;
      session.setScaling('actual');
      session.setScaling('fit');
      expect(rfb.resizeSession).toBe(before);
    });

    it('captures the current frame as a PNG through noVNC, not a private canvas', async () => {
      const { session, rfb } = await connected();
      const blob = await session.captureFrame();
      expect(blob?.type).toBe('image/png');
      expect(rfb.toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/png');
    });

    it('captureFrame resolves null when noVNC throws (no framebuffer yet)', async () => {
      const { session, rfb } = await connected();
      rfb.toBlob = vi.fn(() => { throw new Error('no display'); });
      await expect(session.captureFrame()).resolves.toBeNull();
    });
  });
});
