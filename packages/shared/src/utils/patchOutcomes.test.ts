import { describe, expect, it } from 'vitest';
import { agentSupportsPatchOutcomes, PATCH_OUTCOME_MIN_AGENT_VERSION, patchOutcomesReleased } from './patchOutcomes';

describe('agentSupportsPatchOutcomes', () => {
  it('holds the placeholder minimum until a release ships the agent side', () => {
    expect(PATCH_OUTCOME_MIN_AGENT_VERSION).toBe('999.0.0');
  });

  it.each([null, undefined, '', '   ', 'dev', 'not-a-version', '0.132.1', '0.133.0'])('is false for %j', (version) => {
    expect(agentSupportsPatchOutcomes(version)).toBe(false);
  });

  it('is true at and above the minimum', () => {
    expect(agentSupportsPatchOutcomes(PATCH_OUTCOME_MIN_AGENT_VERSION)).toBe(true);
    expect(agentSupportsPatchOutcomes(' 999.0.1 ')).toBe(true);
    expect(agentSupportsPatchOutcomes('1000.0.0')).toBe(true);
  });
});

describe('patchOutcomesReleased', () => {
  it('is false while the minimum is the placeholder, true once it names a release', () => {
    expect(patchOutcomesReleased()).toBe(false);
    expect(patchOutcomesReleased('0.135.0')).toBe(true);
    expect(patchOutcomesReleased('1.0.0')).toBe(true);
  });
});
