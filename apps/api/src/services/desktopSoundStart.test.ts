import { describe, expect, it } from 'vitest';
import { DESKTOP_SOUND_MIN_AGENT_VERSION } from '@breeze/shared';
import { desktopSoundStart } from './desktopSoundStart';

const NEW = DESKTOP_SOUND_MIN_AGENT_VERSION;
const OLD = '0.133.0';
const offer = (audio: string[], eol = '\r\n') => [
  'v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0 1 2',
  'm=video 9 UDP/TLS/RTP/SAVPF 96', 'c=IN IP4 0.0.0.0', 'a=mid:0', 'a=recvonly', 'a=rtpmap:96 H264/90000',
  ...audio,
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', 'a=mid:2', '',
].join(eol);
const AUDIO = ['m=audio 9 UDP/TLS/RTP/SAVPF 0', 'c=IN IP4 0.0.0.0', 'a=mid:1', 'a=recvonly', 'a=rtpmap:0 PCMU/8000'];
const SILENT = ['m=audio 9 UDP/TLS/RTP/SAVPF 0', 'c=IN IP4 0.0.0.0', 'a=mid:1', 'a=rtpmap:0 PCMU/8000', 'a=inactive'];

describe('desktopSoundStart', () => {
  it('lets the sound through when the policy allows it and the agent supports it', () => {
    expect(desktopSoundStart(offer(AUDIO), { hostToViewer: true }, NEW))
      .toEqual({ offer: offer(AUDIO), audio: { hostToViewer: true } });
  });

  it.each([
    ['the policy forbids it', false, NEW],
    ['the policy forbids it and the agent is older', false, OLD],
    ['the agent is older', true, OLD],
    ['the version of the agent is not known', true, null],
  ])('keeps the sound out when %s', (_name, hostToViewer, version) => {
    expect(desktopSoundStart(offer(AUDIO), { hostToViewer }, version))
      .toEqual({ offer: offer(SILENT), audio: { hostToViewer: false } });
  });

  it('does not touch an offer without sound', () => {
    for (const eol of ['\r\n', '\n']) {
      expect(desktopSoundStart(offer([], eol), { hostToViewer: false }, OLD).offer).toBe(offer([], eol));
    }
  });

  // Every way to write an audio section counts.
  it.each([
    ['no direction, which means both', AUDIO.filter((line) => line !== 'a=recvonly')],
    ['two directions', [...AUDIO, 'a=sendrecv']],
    ['a direction with a value', AUDIO.map((line) => (line === 'a=recvonly' ? 'a=recvonly:x' : line))],
    ['capitals', AUDIO.map((line) => line.replace('m=audio', 'm=AUDIO'))],
  ])('keeps the sound out of a section with %s', (_name, audio) => {
    const sent = desktopSoundStart(offer(audio), { hostToViewer: false }, OLD).offer;
    const section = sent.split('\r\n').slice(sent.split('\r\n').findIndex((line) => /^m=audio/i.test(line)));
    expect(section.slice(0, section.findIndex((line) => line.startsWith('m=application'))).filter((line) => /^a=(send|recv|inactive)/.test(line)))
      .toEqual(['a=inactive']);
  });

  it.each(['\n', '\r'])('reads lines that end with %j', (eol) => {
    expect(desktopSoundStart(offer(AUDIO, eol), { hostToViewer: false }, OLD).offer).toBe(offer(SILENT));
  });

  it('keeps the sound out of every section, also the last one', () => {
    const sent = desktopSoundStart(`${offer(AUDIO)}${AUDIO.join('\r\n')}`, { hostToViewer: false }, OLD).offer;
    expect(sent.match(/a=inactive/g)).toHaveLength(2);
    expect(sent.endsWith('a=inactive\r\n')).toBe(true);
    expect(sent.match(/a=recvonly/g)).toHaveLength(1); // the picture
  });
});
