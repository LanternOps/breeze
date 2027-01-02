import { describe, expect, it } from 'vitest';
import policies from '../../../locales/en/policies.json';
import '@/lib/i18n';
import type { FeatureLink } from '../featureTabs/types';
import { changedSettingNames, SETTING_LABELS } from './settingNames';

const link = (featureType: FeatureLink['featureType'], inlineSettings: Record<string, unknown>, featurePolicyId: string | null = null): FeatureLink =>
  ({ id: 'l', featureType, featurePolicyId, inlineSettings }) as FeatureLink;

describe('names of changed settings', () => {
  it('every label is a word of its tab', () => {
    const tabs = policies.configurationPolicies.featureTabs as Record<string, unknown>;
    for (const { tab, labels } of Object.values(SETTING_LABELS)) {
      const words = tabs[tab] as Record<string, unknown>;
      for (const label of Object.values(labels)) expect(words[label], `${tab}.${label}`).toEqual(expect.any(String));
    }
  });

  it('names what differs, and the rest as other settings', () => {
    expect(changedSettingNames(link('event_log', { retentionDays: 30, a: 1 }), link('event_log', { retentionDays: 60, a: 1 }))).toEqual(['Retention (days)']);
    expect(changedSettingNames(link('event_log', { retentionDays: 30, a: 1 }), link('event_log', { retentionDays: 60, a: 2 }))).toEqual(['Retention (days)', 'Other settings']);
    expect(changedSettingNames(link('patch', { rebootPromptTitle: 'a', rebootPromptBody: 'a' }), link('patch', {}))).toEqual(['Restart prompt text']);
  });

  it('is empty when nothing can be named', () => {
    expect(changedSettingNames(link('security', { x: 1 }), link('security', { x: 2 }))).toEqual([]);
    expect(changedSettingNames(link('software_policy', {}, 'a'), link('software_policy', {}, 'b'))).toEqual([]);
  });
});
