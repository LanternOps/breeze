import { afterEach, describe, expect, it } from 'vitest';

import { metricsRegistry } from './metricsRegistry';
import './metricsRuntime';
import { notePoolReadOnly, notePoolWritable, noteDiskFullErrorLogged, getDiskFullErrorsLogged } from '../db/readOnlyDatabase';

// #11732: the role-agnostic series behind BreezeDbReadOnly and BreezeDbDiskFullErrors.
describe('runtime database storage series (#11732)', () => {
  afterEach(() => notePoolWritable());

  it('publishes the pool read-only flag at scrape time', async () => {
    notePoolWritable();
    expect(await metricsRegistry.metrics()).toMatch(/^breeze_db_read_only 0$/m);
    notePoolReadOnly();
    expect(await metricsRegistry.metrics()).toMatch(/^breeze_db_read_only 1$/m);
  });

  it('publishes the disk-full error count, and it survives resetMetrics()', async () => {
    noteDiskFullErrorLogged();
    noteDiskFullErrorLogged();
    const expected = getDiskFullErrorsLogged();
    expect(expected).toBeGreaterThanOrEqual(2);
    metricsRegistry.resetMetrics();
    const line = (n: number) => new RegExp(`^breeze_db_disk_full_errors_total ${n}$`, 'm');
    expect(await metricsRegistry.metrics()).toMatch(line(expected));
    // A second scrape with nothing new must not double-count.
    expect(await metricsRegistry.metrics()).toMatch(line(expected));
    noteDiskFullErrorLogged();
    expect(await metricsRegistry.metrics()).toMatch(line(expected + 1));
  });
});
