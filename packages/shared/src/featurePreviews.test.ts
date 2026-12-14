import { describe, expect, it } from 'vitest';
import { HIDDEN_FEATURE_KEYS } from './featureMaturity';
import {
  HIDDEN_FEATURE_LABELS,
  PREVIEW_REASON_MAX_LENGTH,
  PREVIEW_REASON_MIN_LENGTH,
} from './featurePreviews';
import * as barrel from './index';

describe('preview feature labels', () => {
  it('HIDDEN_FEATURE_LABELS has a non-empty name and description for every hidden key and no other key', () => {
    expect(Object.keys(HIDDEN_FEATURE_LABELS).sort()).toEqual([...HIDDEN_FEATURE_KEYS].sort());
    for (const key of HIDDEN_FEATURE_KEYS) {
      const label = HIDDEN_FEATURE_LABELS[key];
      expect(label.name.trim()).not.toBe('');
      expect(label.description.trim()).not.toBe('');
    }
    expect(Object.isFrozen(HIDDEN_FEATURE_LABELS)).toBe(true);
  });

  it('pins the phase-1 English labels', () => {
    expect(HIDDEN_FEATURE_LABELS.asset_circuits).toEqual({
      name: 'Asset circuits',
      description: 'WAN circuits on devices and network assets, with provider and served sites.',
    });
    expect(HIDDEN_FEATURE_LABELS.device_compare).toEqual({
      name: 'Device comparison',
      description: 'Compare the hardware and software of selected devices side by side.',
    });
    expect(HIDDEN_FEATURE_LABELS.session_recording).toEqual({
      name: 'Session recording link',
      description: "A link to a remote session's recording in session history.",
    });
    expect(HIDDEN_FEATURE_LABELS.remote_multi_monitor).toEqual({
      name: 'Display picker (viewer)',
      description: 'Choose which display to view in the remote desktop viewer.',
    });
    expect(HIDDEN_FEATURE_LABELS.device_list_v2).toEqual({
      name: 'New device list',
      description: 'The Devices page list that filters, sorts and pages on the server.',
    });
  });

  it('reason bounds are 10 to 500, and the module is exported from the root barrel', () => {
    expect(PREVIEW_REASON_MIN_LENGTH).toBe(10);
    expect(PREVIEW_REASON_MAX_LENGTH).toBe(500);
    expect(barrel.HIDDEN_FEATURE_LABELS).toBe(HIDDEN_FEATURE_LABELS);
    expect(barrel.PREVIEW_REASON_MIN_LENGTH).toBe(PREVIEW_REASON_MIN_LENGTH);
    expect(barrel.PREVIEW_REASON_MAX_LENGTH).toBe(PREVIEW_REASON_MAX_LENGTH);
  });
});
