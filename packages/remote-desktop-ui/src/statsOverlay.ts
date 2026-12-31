// Stats overlay (#8241): what the toggleable in-session overlay shows. The
// numbers come from the existing WebRTC stats reporter (lib/statsReporter.ts)
// and the frame counter; nothing new is measured or sent anywhere.

import type { StatsSample } from './statsReporter';
import { formatViewerString, type ViewerStrings } from './strings/types';

export type OverlayTransport = 'webrtc' | 'websocket' | 'vnc';

const DASH = '—';

function bitrate(kbps: number, strings: ViewerStrings): string {
  return kbps >= 1000
    ? formatViewerString(strings.statsBitrateMbps, { value: (kbps / 1000).toFixed(1) })
    : formatViewerString(strings.statsBitrateKbps, { value: kbps });
}

export function statsOverlayRows(input: {
  transport: OverlayTransport;
  fps: number;
  sample: StatsSample | null;
}, strings: ViewerStrings): Array<[label: string, value: string]> {
  const { transport, fps, sample } = input;
  if (transport === 'vnc') {
    // noVNC draws frames itself; the viewer has no frame count for it.
    return [[strings.statsTransport, 'VNC']];
  }
  if (transport === 'websocket') {
    return [[strings.statsTransport, 'WebSocket (JPEG)'], [strings.statsFps, String(fps)]];
  }
  const path = sample?.iceLocal ? ` · ${sample.iceLocal} → ${sample.iceRemote || DASH}` : '';
  const codec = [sample?.codec, sample?.decoder].filter(Boolean).join(' · ');
  return [
    [strings.statsTransport, `WebRTC${path}`],
    [strings.statsRtt, sample ? formatViewerString(strings.statsRttValue, { ms: sample.rttMs }) : DASH],
    [strings.statsFps, String(fps)],
    [strings.statsBitrate, sample ? bitrate(sample.kbps, strings) : DASH],
    [strings.statsLoss, sample && sample.lossPct !== null ? `${sample.lossPct}%` : DASH],
    [strings.statsCodec, codec || DASH],
  ];
}
