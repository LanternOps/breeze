import { expect, it } from 'vitest';
import { monitorConditionSchemas } from '@breeze/shared';
import {
  BUILT_IN_MONITOR_DEFAULTS,
  BUILT_IN_MONITORS_VERSION,
  defaultsToProvision,
} from './builtInMonitors';
import { BACKUP_CONTINUITY_BUILTIN_KEYS } from './builtInBackupMonitorAttach';

// #13261: backup failure alerting must exist out of the box.
it('v7 adds the two partner-wide backup continuity defaults', () => {
  expect(BUILT_IN_MONITORS_VERSION).toBeGreaterThanOrEqual(7);
  const added = BUILT_IN_MONITOR_DEFAULTS.filter((d) => d.sinceVersion === 7);
  expect(added).toEqual([
    {
      key: 'backup_missed',
      name: 'No successful backup in 48 hours',
      description: expect.stringContaining('48 hours'),
      kind: 'backup_continuity',
      condition: { check: 'no_successful_backup', maxAgeHours: 48 },
      severity: 'high',
      cooldownMinutes: 240,
      sinceVersion: 7,
    },
    {
      key: 'backup_failing',
      name: 'Backups failing repeatedly',
      description: expect.stringContaining('two backups in a row'),
      kind: 'backup_continuity',
      condition: { check: 'consecutive_failures', failureCount: 2 },
      severity: 'high',
      cooldownMinutes: 240,
      sinceVersion: 7,
    },
  ]);
  for (const def of added) {
    expect(monitorConditionSchemas.backup_continuity.safeParse(def.condition).success).toBe(true);
  }
  expect([...BACKUP_CONTINUITY_BUILTIN_KEYS]).toEqual(added.map((d) => d.key));
});

it('a partner already at v6 gets the backup defaults; one at v7 gets no backup default', () => {
  expect(defaultsToProvision(6).filter((d) => d.kind === 'backup_continuity').map((d) => d.key)).toEqual(['backup_missed', 'backup_failing']);
  expect(defaultsToProvision(7).filter((d) => d.kind === 'backup_continuity')).toEqual([]);
});
