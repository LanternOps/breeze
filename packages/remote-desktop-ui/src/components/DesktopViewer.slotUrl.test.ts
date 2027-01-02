import { describe, it, expect } from 'vitest';
// Source-derived wiring guard (the viewer has no React harness, see
// DesktopViewer.iceFailure.test.ts). The follow behaviour itself is tested in
// lib/api.test.ts.
import source from './DesktopViewer.tsx?raw';

describe('VNC downgrade request', () => {
  const at = source.indexOf('/api/v1/vnc-viewer/downgrade-to-vnc');
  const block = source.slice(source.lastIndexOf('if (auth.sessionId) {', at), source.indexOf('if (!res.ok)', at));

  it('goes through fetchFromAgentOwner and keeps its url, method and header', () => {
    expect(at).toBeGreaterThan(-1);
    expect(block).toContain('fetchFromAgentOwner(auth.apiUrl,');
    expect(block).toContain('`${url}/api/v1/vnc-viewer/downgrade-to-vnc`');
    expect(block).toContain("method: 'POST'");
    expect(block).toContain('headers: { Authorization: `Bearer ${auth.accessToken}` }');
  });

  it('leaves upgrade-to-webrtc on a plain fetch', () => {
    expect(source).toContain('fetch(`${auth.apiUrl}/api/v1/vnc-viewer/upgrade-to-webrtc`');
  });
});
