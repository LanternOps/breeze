import { monitorConditionSchemas } from '@breeze/shared';
import type { MonitorKindSpec } from './types';

type C = {
  check: 'not_protected' | 'definitions_stale' | 'realtime_disabled' | 'threats_present';
  staleAfterDays?: number;
  minThreatCount?: number;
  durationMinutes?: number;
};

// Authoring and handler shapes are identical here — only the discriminant
// `type: 'antivirus'` needs adding.
export const antivirusKind: MonitorKindSpec<C> = {
  kind: 'antivirus',
  conditionSchema: monitorConditionSchemas.antivirus,
  overridableKeys: ['staleAfterDays', 'minThreatCount', 'durationMinutes'],
  defaultSeverity: 'high',
  agentDelivered: false,
  titleTemplate: 'Antivirus Issue on {{deviceName}}',
  // `description` is the met-handler text (withMetConditionDescriptions), which
  // every outcome returns and which carries the number for the numeric checks.
  // `actualValue` is only set by definitions_stale / threats_present (#14476).
  messageTemplate: '{{ruleName}}: {{description}}',
  toAlertCondition: (c) => ({
    type: 'antivirus',
    check: c.check,
    ...(c.staleAfterDays != null ? { staleAfterDays: c.staleAfterDays } : {}),
    ...(c.minThreatCount != null ? { minThreatCount: c.minThreatCount } : {}),
    ...(c.durationMinutes != null ? { durationMinutes: c.durationMinutes } : {}),
  }),
};
