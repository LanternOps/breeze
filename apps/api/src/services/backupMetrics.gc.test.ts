import { expect, it } from 'vitest';
import { recordBackupGcUnit } from './backupMetrics';
import { metricsRegistry } from './metricsRegistry';

// The split worker scrapes this registry directly and never imports routes/metrics.
it('exposes all GC block reasons at zero before the first worker sweep and counts each unit once', async () => {
  const metric = metricsRegistry.getSingleMetric('breeze_backup_gc_units_total');
  expect(metric).toBeDefined();
  const reasons = [
    'live_set_budget', 'manifest_unreadable', 'system_state_unreadable',
    'cross_root', 'relist_failed', 'listing_failed', 'sweep_error',
  ];
  const baseline = (await metric!.get()).values;
  expect(baseline).toHaveLength(reasons.length + 2);
  expect(baseline).toContainEqual({ labels: { outcome: 'deferred', reason: 'fence_unresolved' }, value: 0 });
  for (const reason of reasons) {
    expect(baseline).toContainEqual({ labels: { outcome: 'blocked', reason }, value: 0 });
  }
  recordBackupGcUnit('blocked', 'live_set_budget');
  recordBackupGcUnit('blocked', 'live_set_budget');
  recordBackupGcUnit('deferred', 'fence_unresolved');
  recordBackupGcUnit('swept', 'none');
  expect((await metric!.get()).values.filter(v => v.value > 0)).toEqual(expect.arrayContaining([
    { labels: { outcome: 'blocked', reason: 'live_set_budget' }, value: 2 },
    { labels: { outcome: 'deferred', reason: 'fence_unresolved' }, value: 1 },
    { labels: { outcome: 'swept', reason: 'none' }, value: 1 },
  ]));
});
