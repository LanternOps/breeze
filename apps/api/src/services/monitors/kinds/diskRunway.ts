import { monitorConditionSchemas } from '@breeze/shared';
import type { DiskRunwayCondition } from '../../alertConditions/types';
import type { MonitorKindSpec } from './types';

type C = Omit<DiskRunwayCondition, 'type'>;

/**
 * Disk space over time (#13090, contract C7). Server-evaluated from the stored
 * nightly forecast on `device_volumes`; nothing is delivered to the agent, and
 * it is evaluated only after each nightly forecast
 * (`services/monitors/diskRunway/orgSweep.ts`), never by the minute sweep.
 *
 * Later nights dedupe against an open alert, so neither text carries a
 * countdown that would go stale: the title names the monitor's window, which
 * stays true while the alert is open, and is written once. The message is
 * dated with the day the forecast was computed for, and the nightly pass
 * rewrites it in place when the stored forecast moves (#13177,
 * `monitors/diskRunway/messageRefresh.ts`). `mountPoint` is the catalog's
 * `mount_point` exactly as stored.
 */
export const diskRunwayKind: MonitorKindSpec<C> = {
  kind: 'disk_runway',
  conditionSchema: monitorConditionSchemas.disk_runway,
  overridableKeys: ['withinDays'],
  defaultSeverity: 'medium',
  agentDelivered: false,
  titleTemplate: '{{mountPoint}} on {{deviceName}} is projected to fill within {{withinDays}} days',
  messageTemplate:
    '{{ruleName}}: as of {{computedFor}}, {{mountPoint}} on {{deviceName}} is projected to fill around {{projectedFullOn}} (alert window {{withinDays}} days)',
  toAlertCondition: (condition) => ({ type: 'disk_runway', ...condition }),
};
