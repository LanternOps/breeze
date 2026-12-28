/** The two counters the watchdog reads. A field the browser does not report is undefined, never 0. */
export interface InboundVideoSample {
  packetsReceived?: number;
  framesDecoded?: number;
}

const counter = (value: unknown) => (typeof value === 'number' ? value : undefined);

/** The incoming video's counters, or null when the report has none. */
export function readInboundVideo(report: RTCStatsReport): InboundVideoSample | null {
  let sample: InboundVideoSample | null = null;
  report.forEach((stat: Record<string, unknown>) => {
    if (sample || stat.type !== 'inbound-rtp' || stat.kind !== 'video') return;
    sample = { packetsReceived: counter(stat.packetsReceived), framesDecoded: counter(stat.framesDecoded) };
  });
  return sample;
}
