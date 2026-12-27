import { describe, it, expect } from 'vitest';
import { CONFIG_FEATURE_TYPES, RETIRED_CONFIG_FEATURE_TYPES } from '@breeze/shared';

import { ALL_FEATURE_TYPES, EFFECTIVE_CONFIG_APPLIED_BY_DEFAULT } from './DeviceEffectiveConfigTab';

// Guards against the cross-package drift in issue #2004: the device Effective
// Configuration tab must know exactly the canonical CONFIG_FEATURE_TYPES
// (single source of truth in @breeze/shared). Mirrors the api-side enum parity test.
describe('device Effective Config tab feature-type parity (#2004)', () => {
  it('renders exactly the canonical feature types', () => {
    expect([...ALL_FEATURE_TYPES].sort()).toEqual([...CONFIG_FEATURE_TYPES].sort());
  });

  it('keeps only the two baselines that apply a value out of the "Not enforced" strip', () => {
    expect([...EFFECTIVE_CONFIG_APPLIED_BY_DEFAULT]).toEqual(['remote_access', 'pam']);
  });
});

it('renders no retired feature types', () => {
  for (const retired of RETIRED_CONFIG_FEATURE_TYPES) expect(ALL_FEATURE_TYPES as readonly string[]).not.toContain(retired);
});
