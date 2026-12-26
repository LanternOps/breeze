import { agentSupportsSoundPolicy } from '@breeze/shared';

/**
 * What a desktop start tells the agent about the device's sound. The server decides:
 * sound is part of the negotiation only when the policy allows it and the agent
 * supports the sound policy.
 */
export function desktopSoundStart(
  offer: string,
  policy: { hostToViewer: boolean },
  agentVersion: string | null | undefined,
): { offer: string; audio: { hostToViewer: boolean } } {
  const allowed = policy.hostToViewer && agentSupportsSoundPolicy(agentVersion);
  return { offer: allowed ? offer : withoutSound(offer), audio: { hostToViewer: allowed } };
}

const DIRECTION = /^a=(?:sendrecv|sendonly|recvonly|inactive)(?::|$)/i;

/**
 * Marks every audio section `inactive`: the answer has to accept that, and the
 * number and order of the sections stay, so the picture and the control
 * channels are not touched. The agent also ends a line at a lone CR, and reads
 * the kind of a section in any case.
 */
function withoutSound(offer: string): string {
  if (!/(?:^|[\r\n])m=audio/i.test(offer)) return offer;
  const out: string[] = [];
  let inAudio = false;
  const close = () => {
    if (inAudio) out.push('a=inactive');
  };
  for (const line of offer.split(/[\r\n]+/)) {
    if (line === '') continue;
    if (/^m=/i.test(line)) {
      close();
      inAudio = /^m=audio/i.test(line);
    }
    if (!inAudio || !DIRECTION.test(line)) out.push(line);
  }
  close();
  return `${out.join('\r\n')}\r\n`;
}
