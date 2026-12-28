import {
  isAllowedLauncherScheme,
  MAX_ENROLLMENT_DEVICE_COUNT,
  type InheritableAiBudgetSettings,
  type InheritableDefaultSettings,
  type RemoteAccessProvider,
} from '@breeze/shared';
import { TOOL_RATE_LIMIT_MULTIPLIER_MAX, TOOL_RATE_LIMIT_MULTIPLIER_MIN } from '@/lib/aiBudget';

/**
 * What `PATCH /orgs/partners/me` takes for these fields (partnerSettingsSchema
 * in apps/api/src/routes/orgs.ts). The server refuses the save of all ten tabs
 * for one wrong value, so the form says it on the field first.
 */
export const AI_LIMIT_RANGES = {
  maxTurnsPerSession: { min: 1, max: 200 },
  messagesPerMinutePerUser: { min: 1, max: 100 },
  messagesPerHourPerOrg: { min: 1, max: 10_000 },
  toolRateLimitMultiplier: { min: TOOL_RATE_LIMIT_MULTIPLIER_MIN, max: TOOL_RATE_LIMIT_MULTIPLIER_MAX },
} as const;

export const ENROLLMENT_DEVICE_COUNT_RANGE = { min: 1, max: MAX_ENROLLMENT_DEVICE_COUNT } as const;

/** In form order, so the status line opens the first wrong field. */
export const AI_LIMIT_FIELD_IDS = {
  monthlyBudgetCents: 'partner-ai-budget-monthly-budget',
  dailyBudgetCents: 'partner-ai-budget-daily-budget',
  maxTurnsPerSession: 'partner-ai-budget-max-turns',
  messagesPerMinutePerUser: 'partner-ai-budget-messages-per-minute',
  messagesPerHourPerOrg: 'partner-ai-budget-messages-per-hour',
  toolRateLimitMultiplier: 'partner-ai-budget-tool-rate-limit-multiplier',
} as const;
export type AiLimitKey = keyof typeof AI_LIMIT_FIELD_IDS;

const inRange = (value: number, range: { min: number; max: number }) =>
  Number.isInteger(value) && value >= range.min && value <= range.max;

/** A blank field is "not set" and always fine. */
export function isAiLimitValid(key: AiLimitKey, value: number | null | undefined): boolean {
  if (value === undefined || value === null) return true;
  if (key === 'monthlyBudgetCents' || key === 'dailyBudgetCents') return Number.isInteger(value) && value >= 0;
  return inRange(value, AI_LIMIT_RANGES[key]);
}

export const invalidAiLimits = (budgets: InheritableAiBudgetSettings): AiLimitKey[] =>
  (Object.keys(AI_LIMIT_FIELD_IDS) as AiLimitKey[]).filter((key) => !isAiLimitValid(key, budgets[key]));

export const isEnrollmentDeviceCountValid = (value: InheritableDefaultSettings['defaultEnrollmentDeviceCount']): boolean =>
  value === undefined || value === null || inRange(value, ENROLLMENT_DEVICE_COUNT_RANGE);

export type ProviderField = 'name' | 'url' | 'field';
export const providerFieldId = (providerId: string, field: ProviderField | 'password') => `partner-remote-provider-${providerId}-${field}`;

/** The fields of one remote tool that the server would refuse, in form order. */
export function invalidProviderFields(provider: RemoteAccessProvider): ProviderField[] {
  const wrong: ProviderField[] = [];
  if (provider.name.trim() === '' || provider.name.length > 100) wrong.push('name');
  if (!provider.urlTemplate.includes('{id}') || provider.urlTemplate.length > 2000 || !isAllowedLauncherScheme(provider.urlTemplate)) wrong.push('url');
  if (provider.customFieldKey.trim() === '' || provider.customFieldKey.length > 100) wrong.push('field');
  return wrong;
}
