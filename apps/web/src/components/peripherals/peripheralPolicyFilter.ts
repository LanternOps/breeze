// The filter of the peripheral policies: one device class, one action and
// whether a policy is active. GET /peripherals/policies takes each of them once.
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import { legacyKey } from '../networkAssets/legacyAssetKeys';
import type { LegacyFilterKeys } from '../shared/filter/legacyFilterKeys';

export const POLICIES_HASH_PREFIX = 'policies';

const DEVICE_CLASSES = ['storage', 'all_usb', 'bluetooth', 'thunderbolt'] as const;
const POLICY_ACTIONS = ['allow', 'block', 'read_only', 'alert'] as const;
const ACTIVE = ['true', 'false'] as const;

/** Each field is named as its query parameter. */
export const POLICY_FILTER_VALUES = { deviceClass: DEVICE_CLASSES, action: POLICY_ACTIONS, isActive: ACTIVE } as const;

/** A class or an action that this page does not know yet keeps its own word. */
export const deviceClassLabel = (t: TFunction<'peripherals'>, value: string): string =>
  t(/* i18n-dynamic */ `peripherals:peripheralPoliciesList.classes.${value}`, { defaultValue: value.replaceAll('_', ' ') });
export const policyActionLabel = (t: TFunction<'peripherals'>, value: string): string =>
  t(/* i18n-dynamic */ `peripherals:peripheralPoliciesList.actions.${value}`, { defaultValue: value.replaceAll('_', ' ') });

export function peripheralPolicyFilterFields(t: TFunction<'peripherals'>): FilterFieldDefinition[] {
  const field = (key: keyof typeof POLICY_FILTER_VALUES, label: string, enumLabels: Record<string, string>): FilterFieldDefinition => ({
    key, label, category: 'peripheralPolicy', categoryLabel: t('peripherals:peripheralPage.tabs.policies'), type: 'enum', operators: ['equals'],
    enumValues: [...POLICY_FILTER_VALUES[key]], enumLabels,
  });
  return [
    field('deviceClass', t('peripherals:peripheralPoliciesList.classFilterLabel'), Object.fromEntries(DEVICE_CLASSES.map((value) => [value, deviceClassLabel(t, value)]))),
    field('action', t('peripherals:peripheralPoliciesList.actionFilterLabel'), Object.fromEntries(POLICY_ACTIONS.map((value) => [value, policyActionLabel(t, value)]))),
    field('isActive', t('peripherals:peripheralPoliciesList.statusFilterLabel'), { true: t('common:states.active'), false: t('common:states.inactive') }),
  ];
}

const old = (field: keyof typeof POLICY_FILTER_VALUES) => legacyKey((value) =>
  ((POLICY_FILTER_VALUES[field] as readonly string[]).includes(value) ? { field, operator: 'equals' as const, value } : undefined));

/** The keys of links from before `filters`. A value that none of them had narrows nothing, as it did. */
export const POLICY_LEGACY_KEYS: LegacyFilterKeys = { class: old('deviceClass'), action: old('action'), active: old('isActive') };
