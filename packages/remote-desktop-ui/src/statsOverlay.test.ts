import { describe, it, expect } from 'vitest';
import { statsOverlayRows } from './statsOverlay';
import { ENGLISH } from './strings/types';

const sample = {
  rttMs: 42,
  kbps: 2500,
  lossPct: 1.5,
  codec: 'H264',
  decoder: 'VideoToolbox',
  iceLocal: 'relay/udp',
  iceRemote: 'srflx',
};

describe('stats overlay rows', () => {
  it('WebRTC shows RTT, fps, bitrate, loss, codec + decoder and the ICE path', () => {
    expect(statsOverlayRows({ transport: 'webrtc', fps: 58, sample }, ENGLISH)).toEqual([
      ['Transport', 'WebRTC · relay/udp → srflx'],
      ['RTT', '42 ms'],
      ['FPS', '58'],
      ['Bitrate', '2.5 Mbps'],
      ['Loss', '1.5%'],
      ['Codec', 'H264 · VideoToolbox'],
    ]);
  });

  it('shows dashes, not zeros, before the first sample', () => {
    const rows = statsOverlayRows({ transport: 'webrtc', fps: 0, sample: null }, ENGLISH);
    expect(rows).toContainEqual(['RTT', '—']);
    expect(rows).toContainEqual(['Bitrate', '—']);
    expect(rows).toContainEqual(['Loss', '—']);
    expect(rows).toContainEqual(['Transport', 'WebRTC']);
  });

  it('formats low bitrates in kbps and unknown codec/decoder as a dash', () => {
    const rows = statsOverlayRows({ transport: 'webrtc', fps: 30, sample: { ...sample, kbps: 640, codec: '', decoder: '', lossPct: null } }, ENGLISH);
    expect(rows).toContainEqual(['Bitrate', '640 kbps']);
    expect(rows).toContainEqual(['Codec', '—']);
    expect(rows).toContainEqual(['Loss', '—']);
  });

  it('the fallback transports only have a frame rate to show', () => {
    expect(statsOverlayRows({ transport: 'websocket', fps: 12, sample: null }, ENGLISH)).toEqual([
      ['Transport', 'WebSocket (JPEG)'],
      ['FPS', '12'],
    ]);
    expect(statsOverlayRows({ transport: 'vnc', fps: 0, sample: null }, ENGLISH)).toEqual([
      ['Transport', 'VNC'],
    ]);
  });
});
