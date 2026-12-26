import { describe, expect, it } from 'vitest';
import { agentSupportsSoundPolicy, DESKTOP_SOUND_MIN_AGENT_VERSION } from './desktopSound';

describe('agentSupportsSoundPolicy', () => {
  it.each([undefined, null, '', 'dev', 'x', '0.133.0', '0.134.0'])('says no for %s', (version) => {
    expect(agentSupportsSoundPolicy(version)).toBe(false);
  });
  it('says yes from the minimum on', () => {
    expect(agentSupportsSoundPolicy(DESKTOP_SOUND_MIN_AGENT_VERSION)).toBe(true);
  });
});
