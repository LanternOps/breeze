import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const h = vi.hoisted(() => ({
  context: 'none',
  conversionContexts: [] as string[],
  markerContexts: [] as string[],
  convertPartnerLegacy: vi.fn(),
  previewPartnerConversion: vi.fn(),
  retireSource: vi.fn(),
  captureException: vi.fn(),
  execute: vi.fn(),
  inactiveRows: [] as Array<Record<string, unknown>>,
  executeRows: [] as Array<Record<string, unknown>>,
  updateSet: vi.fn(),
  countRows: [{ rules: 0, watches: 0 }],
}));

vi.mock('../../../db', () => ({
  db: {
    execute: h.execute,
    update: vi.fn(() => ({ set: h.updateSet.mockImplementation(() => { h.markerContexts.push(h.context); return { where: vi.fn(async () => undefined) }; }) })),
    select: vi.fn(() => ({ from: vi.fn(async () => h.countRows) })),
  },
  runOutsideDbContext: async (fn: () => unknown) => {
    const previous = h.context; h.context = 'none';
    try { return await fn(); } finally { h.context = previous; }
  },
  withSystemDbAccessContext: async (fn: () => unknown) => {
    if (h.context !== 'none') throw new Error('nested DB context');
    h.context = 'system';
    try { return await fn(); } finally { h.context = 'none'; }
  },
}));
vi.mock('./index', () => ({
  convertPartnerLegacy: h.convertPartnerLegacy,
  previewPartnerConversion: h.previewPartnerConversion,
  retireSource: h.retireSource,
  ConversionError: class extends Error { constructor(readonly code: string, message: string) { super(message); } },
}));
vi.mock('../../sentry', () => ({ captureException: h.captureException }));
vi.mock('../../featureConfigResolver', () => ({ createSystemAuthContext: () => ({ scope: 'system' }) }));

import { runLegacyAlertingRetirement, LEGACY_ALERTING_RETRY_DELAYS_MS, checkLegacyAlertingRetired, LegacyAlertingUnretiredError, retirePreviewRefusals, listPartnersWithUnretiredLegacyAlerting, listInactivePolicyLegacySources } from './retirementSweep';
import { ConversionError } from './index';
import type { PartnerConversionPreview } from './types';

beforeEach(() => {
  vi.resetAllMocks();
  h.context = 'none';
  h.conversionContexts = [];
  h.markerContexts = [];
  vi.stubEnv('BREEZE_LEGACY_ALERTING_SWEEP', 'true');
  h.executeRows = [];
  h.inactiveRows = [];
  h.execute.mockImplementationOnce(async () => h.executeRows)
    .mockImplementation(async () => h.inactiveRows);
  h.countRows = [{ rules: 0, watches: 0 }];
  h.previewPartnerConversion.mockImplementation(async (partnerId: string) => ({
    partnerId, previewHash: 'a'.repeat(64), policies: 0, rows: 0, convertible: 0, unconvertible: [],
  }));
  h.retireSource.mockResolvedValue({ conversionId: 'ledger-1' });
  delete process.env.BREEZE_LEGACY_ALERTING_SWEEP;
});

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('runLegacyAlertingRetirement (W05d)', () => {
  it('opens conversion transactions outside caller context and writes the marker separately (D30)', async () => {
    h.context = 'request';
    h.executeRows = [{ partner_id: 'p1' }];
    const recordContext = () => { h.conversionContexts.push(h.context); };
    h.previewPartnerConversion.mockImplementationOnce(async () => {
      recordContext();
      return { partnerId: 'p1', previewHash: 'hash', policies: 1, rows: 1, convertible: 0,
        unconvertible: [{ sourceTable: 'config_policy_alert_rules', sourceId: 'r1', name: 'Custom',
          reason: 'unconvertible:custom_condition', policyId: null, policyName: null }] };
    });
    h.convertPartnerLegacy.mockImplementationOnce(async () => { recordContext(); return { converted: 0 }; });
    h.retireSource.mockImplementationOnce(async () => { recordContext(); return { conversionId: 'ledger' }; });
    expect(await runLegacyAlertingRetirement()).toMatchObject({ partners: 1, retired: 1, failed: 0 });
    expect(h.conversionContexts).toEqual(['none', 'none', 'none']);
    expect(h.markerContexts).toEqual(['system']);
    expect(h.context).toBe('request');
  });
  it('sweeps only partners that still own unretired legacy rows and records the marker', async () => {
    h.executeRows = [{ partner_id: 'p1' }, { partner_id: 'p2' }];
    h.previewPartnerConversion.mockResolvedValueOnce({ partnerId: 'p1', previewHash: 'a'.repeat(64), policies: 1,
      rows: 3, convertible: 2, unconvertible: [{ sourceTable: 'config_policy_alert_rules', sourceId: 'r1',
        name: 'Custom', reason: 'unconvertible:custom_condition', policyId: 'pol', policyName: 'Servers' }] });
    h.convertPartnerLegacy.mockResolvedValueOnce({ policies: 1, converted: 2, unconvertible: 1 });
    h.convertPartnerLegacy.mockResolvedValueOnce({ policies: 0, converted: 0, unconvertible: 0 });
    const out = await runLegacyAlertingRetirement();
    expect(h.convertPartnerLegacy).toHaveBeenCalledTimes(2);
    expect(h.convertPartnerLegacy).toHaveBeenCalledWith('p1', 'a'.repeat(64), expect.objectContaining({ scope: 'system' }), { sources: 'retired_runtime_only' });
    expect(h.retireSource).toHaveBeenCalledWith('config_policy_alert_rules', 'r1', 'unconvertible:custom_condition', expect.objectContaining({ scope: 'system' }));
    expect(out).toMatchObject({ partners: 2, converted: 2, retired: 1, failed: 0 });
    expect(h.updateSet).toHaveBeenCalledTimes(1);
  });
  it('retires inactive policy rules and watches before previewing active children', async () => {
    h.executeRows = [{ partner_id: 'p1' }];
    h.inactiveRows = [
      { source_table: 'config_policy_alert_rules', source_id: 'inactive-rule', name: 'CPU', policy_id: 'parent' },
      { source_table: 'config_policy_monitoring_watches', source_id: 'inactive-watch', name: 'Service', policy_id: 'parent' },
    ];
    h.previewPartnerConversion.mockImplementationOnce(async () => {
      expect(h.retireSource.mock.calls.map(([table, id, reason]) => ({ table, id, reason }))).toEqual([
        { table: 'config_policy_alert_rules', id: 'inactive-rule', reason: 'unconvertible:policy_inactive' },
        { table: 'config_policy_monitoring_watches', id: 'inactive-watch', reason: 'unconvertible:policy_inactive' },
      ]);
      expect(h.context).toBe('none');
      return { partnerId: 'p1', previewHash: 'active-child', policies: 1, rows: 1, convertible: 1, unconvertible: [] };
    });
    h.convertPartnerLegacy.mockResolvedValueOnce({ converted: 1 });
    expect(await runLegacyAlertingRetirement()).toMatchObject({ partners: 1, converted: 1, retired: 2, failed: 0 });
    expect(h.convertPartnerLegacy).toHaveBeenCalledWith('p1', 'active-child', expect.anything(), { sources: 'retired_runtime_only' });
    expect(h.updateSet).toHaveBeenCalledTimes(1);
  });
  it('keeps the previous marker when a sweep converts and retires nothing', async () => {
    h.executeRows = [{ partner_id: 'p1' }];
    h.convertPartnerLegacy.mockResolvedValueOnce({ converted: 0 });
    expect(await runLegacyAlertingRetirement()).toMatchObject({ partners: 1, converted: 0, retired: 0, failed: 0 });
    expect(h.updateSet).not.toHaveBeenCalled();
  });
  it('tolerates an inactive source retired concurrently without reporting it twice', async () => {
    h.executeRows = [{ partner_id: 'p1' }];
    h.inactiveRows = [{ source_table: 'config_policy_alert_rules', source_id: 'r1', name: 'CPU', policy_id: 'parent' }];
    h.retireSource.mockRejectedValueOnce(new ConversionError('already_converted', 'completed'));
    h.convertPartnerLegacy.mockResolvedValueOnce({ converted: 0 });
    expect(await runLegacyAlertingRetirement()).toMatchObject({ partners: 1, retired: 0, failed: 0 });
    expect(h.updateSet).not.toHaveBeenCalled();
  });
  it('one partner failing never blocks the rest, and is reported to Sentry', async () => {
    h.executeRows = [{ partner_id: 'p1' }, { partner_id: 'p2' }];
    h.convertPartnerLegacy.mockRejectedValueOnce(new Error('boom'));
    h.convertPartnerLegacy.mockResolvedValueOnce({ policies: 0, converted: 1, unconvertible: 0 });
    const out = await runLegacyAlertingRetirement();
    expect(out).toMatchObject({ partners: 1, failed: 1, converted: 1 });
    expect(h.captureException).toHaveBeenCalledWith(expect.any(Error), undefined, expect.objectContaining({ area: 'legacy_alerting_sweep', partnerId: 'p1' }));
  });
  it('a blocked partner preview cannot convert, retire or record a completed sweep', async () => {
    h.executeRows = [{ partner_id: 'p1' }];
    const error = new Error('CONVERSION_PREREQUISITE_MISSING');
    h.previewPartnerConversion.mockRejectedValueOnce(error);
    const out = await runLegacyAlertingRetirement();
    expect(out).toMatchObject({ partners: 0, converted: 0, retired: 0, failed: 1 });
    expect(h.convertPartnerLegacy).not.toHaveBeenCalled();
    expect(h.retireSource).not.toHaveBeenCalled();
    expect(h.updateSet).not.toHaveBeenCalled();
    expect(h.captureException).toHaveBeenCalledWith(error, undefined, expect.objectContaining({ partnerId: 'p1' }));
  });
  it('BREEZE_LEGACY_ALERTING_SWEEP=false skips conversion but still counts', async () => {
    process.env.BREEZE_LEGACY_ALERTING_SWEEP = 'false';
    h.executeRows = [{ partner_id: 'p1' }];
    h.countRows = [{ rules: 3, watches: 0 }];
    const out = await runLegacyAlertingRetirement();
    expect(h.convertPartnerLegacy).not.toHaveBeenCalled();
    expect(out.remaining).toEqual({ configPolicyAlertRules: 3, configPolicyMonitoringWatches: 0 });
  });
});

describe('runLegacyAlertingRetirement retries (W05d)', () => {
  it('retries a failed pass after the given delays and counts only once, at the end', async () => {
    h.execute.mockReset();
    h.execute.mockRejectedValueOnce(new Error('prologue timeout')).mockResolvedValue([]);
    const result = await runLegacyAlertingRetirement({ retryDelaysMs: [0, 0] });
    expect(h.execute).toHaveBeenCalledTimes(2);
    expect(h.captureException).toHaveBeenCalledWith(expect.any(Error), undefined, expect.objectContaining({ area: 'legacy_alerting_sweep' }));
    expect(result).toMatchObject({ failed: 0, attempts: 2 });
    const { db } = await import('../../../db');
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it('gives up after the last delay without throwing and still runs the count check', async () => {
    h.execute.mockReset();
    h.execute.mockRejectedValue(new Error('down'));
    const result = await runLegacyAlertingRetirement({ retryDelaysMs: [0] });
    expect(h.execute).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ failed: 1, attempts: 2 });
    const { db } = await import('../../../db');
    expect(db.select).toHaveBeenCalledTimes(1);
  });
});

/** Answer the sweep's raw statements by what they ask. `wait` runs when the sweep waits for a partner's lock. */
function answerSweep(opts: { partners: () => string[]; lock?: () => boolean; wait?: () => void }) {
  h.execute.mockReset();
  h.execute.mockImplementation(async (query: unknown) => {
    const text = new PgDialect().sqlToQuery(query as never).sql;
    if (text.includes('pg_try_advisory_xact_lock')) return [{ locked: opts.lock?.() ?? true }];
    if (text.includes('lock_timeout')) return [{ prior_ms: 0 }];
    if (text.includes('pg_advisory_xact_lock')) { opts.wait?.(); return []; }
    if (text.includes('SELECT DISTINCT partner_id')) return opts.partners().map((partner_id) => ({ partner_id }));
    return h.inactiveRows;
  });
}

describe('several processes sweeping at once (#13656 W4f)', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.convertPartnerLegacy.mockResolvedValue({ converted: 0 });
  });

  it('one process: same passes, delays, count and log lines as before', async () => {
    vi.useFakeTimers();
    const passes: number[] = [];
    const startedAt = Date.now();
    try {
      answerSweep({ partners: () => { passes.push(Date.now() - startedAt); return ['p1', 'p2']; } });
      h.convertPartnerLegacy.mockReset();
      h.convertPartnerLegacy
        .mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ converted: 2 })
        .mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ converted: 1 });
      const run = runLegacyAlertingRetirement({ retryDelaysMs: LEGACY_ALERTING_RETRY_DELAYS_MS });
      await vi.runAllTimersAsync();
      expect(await run).toEqual({ partners: 4, converted: 5, retired: 0, failed: 0, skipped: 0, attempts: 3,
        remaining: { configPolicyAlertRules: 0, configPolicyMonitoringWatches: 0 } });
      expect(passes).toEqual([0, 60_000, 360_000]);
      expect(warn.mock.calls).toEqual([
        ['[legacy-alerting-retirement] 1 failure(s); retrying in 60s'],
        ['[legacy-alerting-retirement] 1 failure(s); retrying in 300s'],
      ]);
      expect(error.mock.calls.map((call: unknown[]) => call[0])).toEqual([
        '[legacy-alerting-retirement] partner p1 failed:', '[legacy-alerting-retirement] partner p1 failed:']);
      const { db } = await import('../../../db');
      expect(db.select).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('skips a partner another process is converting, sweeps the rest, and counts after a pass that skipped none', async () => {
    const locks = [false, true];
    answerSweep({ partners: () => ['p1', 'p2'], lock: () => locks.shift() ?? true });
    const { db } = await import('../../../db');
    const countsAtRetry: number[] = [];
    h.convertPartnerLegacy.mockImplementation(async () => {
      countsAtRetry.push(vi.mocked(db.select).mock.calls.length); return { converted: 1 };
    });
    expect(await runLegacyAlertingRetirement({ retryDelaysMs: [0] })).toMatchObject(
      { partners: 3, converted: 3, failed: 0, skipped: 0, attempts: 2, remaining: { configPolicyAlertRules: 0 } });
    expect(h.convertPartnerLegacy.mock.calls.map(([id]) => id)).toEqual(['p2', 'p1', 'p2']);
    expect(countsAtRetry).toEqual([0, 0, 0]);
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([['[legacy-alerting-retirement] 1 partner(s) left to another process; retrying in 0s']]);
    expect(h.captureException).not.toHaveBeenCalled();
  });

  it('only the last attempt waits for a partner; the earlier ones ask once and move on', async () => {
    const asked: string[] = [];
    answerSweep({ partners: () => { asked.push('pass'); return ['p1']; },
      lock: () => { asked.push('try'); return false; }, wait: () => { asked.push('wait'); } });
    h.convertPartnerLegacy.mockResolvedValue({ converted: 1 });
    expect(await runLegacyAlertingRetirement({ retryDelaysMs: [0, 0] })).toMatchObject(
      { partners: 1, converted: 1, failed: 0, skipped: 0, attempts: 3, remaining: { configPolicyAlertRules: 0 } });
    expect(asked).toEqual(['pass', 'try', 'pass', 'try', 'pass', 'wait']);
  });

  it('a partner the last attempt could not get is reported and the rest are swept, then the rows are counted', async () => {
    let waits = 0;
    answerSweep({ partners: () => ['p1', 'p2'], wait: () => {
      if (++waits === 1) throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
    } });
    h.countRows = [{ rules: 3, watches: 0 }];
    expect(await runLegacyAlertingRetirement()).toMatchObject(
      { partners: 1, failed: 0, skipped: 1, attempts: 1, remaining: { configPolicyAlertRules: 3 } });
    expect(h.convertPartnerLegacy.mock.calls.map(([id]) => id)).toEqual(['p2']);
    expect(error.mock.calls[0]![0]).toBe('[legacy-alerting-retirement] partner p1 was not processed: ' +
      'another transaction still held its conversion lock after 300s');
    expect(h.captureException).toHaveBeenCalledWith(expect.any(Error), undefined, { area: 'legacy_alerting_sweep', partnerId: 'p1' });
    expect(h.captureException).toHaveBeenCalledWith(expect.any(LegacyAlertingUnretiredError), undefined, expect.anything());
  });

  it('any other error while waiting on the last attempt is a failure, not a partner left out', async () => {
    answerSweep({ partners: () => ['p1'], wait: () => { throw new Error('connection lost'); } });
    expect(await runLegacyAlertingRetirement()).toMatchObject({ failed: 1, skipped: 0 });
  });

  it.each(['preview_stale', 'conversion_contended', 'already_converted'] as const)(
    '%s is a skip when another process has finished the partner meanwhile', async (code) => {
      const listed = [['p1'], [], []];
      answerSweep({ partners: () => listed.shift() ?? [] });
      h.convertPartnerLegacy.mockRejectedValueOnce(new ConversionError(code, 'lost'));
      expect(await runLegacyAlertingRetirement({ retryDelaysMs: [0] })).toMatchObject(
        { partners: 0, failed: 0, skipped: 0, attempts: 2, remaining: { configPolicyAlertRules: 0 } });
      expect(h.captureException).not.toHaveBeenCalled();
    });

  it('a lost conversion is a skip while another process still has the partner, if an attempt is left', async () => {
    const locks = [true, false];
    answerSweep({ partners: () => ['p1'], lock: () => locks.shift() ?? true });
    h.convertPartnerLegacy.mockRejectedValueOnce(new ConversionError('preview_stale', 'lost'));
    expect(await runLegacyAlertingRetirement({ retryDelaysMs: [0] })).toMatchObject({ partners: 1, failed: 0, skipped: 0, attempts: 2 });
    expect(warn.mock.calls).toEqual([['[legacy-alerting-retirement] 1 partner(s) left to another process; retrying in 0s']]);
    expect(h.captureException).not.toHaveBeenCalled();
  });

  it('on the last attempt, a conversion lost to a transaction still at work waits for it and sweeps the partner again', async () => {
    let waits = 0;
    answerSweep({ partners: () => ['p1'], lock: () => false, wait: () => { waits += 1; } });
    h.convertPartnerLegacy.mockRejectedValueOnce(new ConversionError('preview_stale', 'lost')).mockResolvedValueOnce({ converted: 2 });
    expect(await runLegacyAlertingRetirement()).toMatchObject({ partners: 1, converted: 2, failed: 0, skipped: 0, attempts: 1 });
    expect(waits).toBe(2);
    expect(h.captureException).not.toHaveBeenCalled();
  });

  it('a partner lost twice on the last attempt is a failure, not an endless sweep', async () => {
    answerSweep({ partners: () => ['p1'], lock: () => false });
    h.convertPartnerLegacy.mockRejectedValue(new ConversionError('preview_stale', 'lost'));
    expect(await runLegacyAlertingRetirement()).toMatchObject({ partners: 0, failed: 1, skipped: 0 });
    expect(h.convertPartnerLegacy).toHaveBeenCalledTimes(2);
    expect(h.captureException).toHaveBeenCalledTimes(1);
  });

  it('a partner another process finished during the last attempt needs nothing more', async () => {
    const listed = [['p1'], []];
    answerSweep({ partners: () => listed.shift() ?? [] });
    h.convertPartnerLegacy.mockRejectedValueOnce(new ConversionError('already_converted', 'lost'));
    expect(await runLegacyAlertingRetirement()).toMatchObject({ failed: 0, skipped: 0, remaining: { configPolicyAlertRules: 0 } });
    expect(h.captureException).not.toHaveBeenCalled();
  });

  it('a stale preview with the rows still there and no one else at work is a failure, as before', async () => {
    answerSweep({ partners: () => ['p1'] });
    h.convertPartnerLegacy.mockRejectedValueOnce(new ConversionError('preview_stale', 'edited'));
    expect(await runLegacyAlertingRetirement()).toMatchObject({ failed: 1, skipped: 0, remaining: { configPolicyAlertRules: 0 } });
    expect(h.captureException).toHaveBeenCalledTimes(1);
  });

  it('any other failure is never taken for another process\'s work', async () => {
    const listed = [['p1'], []];
    answerSweep({ partners: () => listed.shift() ?? [] });
    h.convertPartnerLegacy.mockRejectedValueOnce(new ConversionError('blocked', 'cycle'));
    expect(await runLegacyAlertingRetirement()).toMatchObject({ failed: 1, skipped: 0 });
  });
});

describe('LegacyAlertingUnretiredError message', () => {
  it('names no internal wave and tells the operator how to re-run the sweep', () => {
    const msg = new LegacyAlertingUnretiredError({ configPolicyAlertRules: 1, configPolicyMonitoringWatches: 0 }).message;
    expect(msg).not.toMatch(/W05/);
    expect(msg).toMatch(/restart/i);
  });
});

describe('retirePreviewRefusals', () => {
  const item = { sourceTable: 'config_policy_alert_rules' as const, sourceId: 'r1', name: 'Custom',
    reason: 'unconvertible:custom_condition', policyId: null, policyName: null };
  const preview = { partnerId: 'p1', previewHash: 'a'.repeat(64), policies: 0, rows: 1,
    convertible: 0, unconvertible: [item] } satisfies PartnerConversionPreview;
  it('keeps the machine reason verbatim and returns only successful retirements', async () => {
    expect(await retirePreviewRefusals(preview, { scope: 'system' } as never)).toEqual([
      { sourceTable: item.sourceTable, sourceId: 'r1', name: 'Custom', reason: item.reason, policyId: null },
    ]);
    expect(h.retireSource.mock.calls[0]![2]).toBe('unconvertible:custom_condition');
  });
  it('treats already_converted as a completed race without a duplicate report', async () => {
    h.retireSource.mockRejectedValueOnce(new ConversionError('already_converted', 'already completed'));
    expect(await retirePreviewRefusals(preview, { scope: 'system' } as never)).toEqual([]);
  });
  it('does not swallow other errors', async () => {
    h.retireSource.mockRejectedValueOnce(new Error('connection failed'));
    await expect(retirePreviewRefusals(preview, { scope: 'system' } as never)).rejects.toThrow('connection failed');
  });
  it('never retires broad workflows, even from an obsolete preview', async () => {
    const stale = { ...preview, unconvertible: [{ ...item, sourceTable: 'config_policy_automations' as const,
      reason: 'unconvertible:alert_workflow_kept' }] };
    expect(await retirePreviewRefusals(stale, { scope: 'system' } as never)).toEqual([]);
    expect(h.retireSource).not.toHaveBeenCalled();
  });
  it('retires only the five removed-runtime sources in a mixed legacy/network preview', async () => {
    const legacyTables = ['config_policy_alert_rules', 'config_policy_monitoring_watches',
      'alert_templates', 'automations', 'config_policy_automations'] as const;
    const legacy = legacyTables.map((sourceTable, index) => ({ ...item, sourceTable, sourceId: `legacy-${index}` }));
    const network = { ...item, sourceTable: 'network_monitors' as const, sourceId: 'network-1',
      reason: 'unconvertible:multiple_network_rules' };
    const mixed: PartnerConversionPreview = { ...preview, rows: legacy.length + 1,
      unconvertible: [network, ...legacy] };
    const retired = await retirePreviewRefusals(mixed, { scope: 'system' } as never);
    expect(retired.map(row => row.sourceTable)).toEqual([...legacyTables]);
    expect(h.retireSource.mock.calls.map(([table, id, reason]) => ({ table, id, reason })))
      .toEqual(legacy.map(row => ({ table: row.sourceTable, id: row.sourceId, reason: row.reason })));
    expect(h.retireSource).not.toHaveBeenCalledWith('network_monitors', expect.anything(), expect.anything(), expect.anything());
  });
});

describe('checkLegacyAlertingRetired (W05d)', () => {
  it('is silent at zero', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await checkLegacyAlertingRetired();
    expect(err).not.toHaveBeenCalled();
    expect(h.captureException).not.toHaveBeenCalled();
  });
  it('logs at error level and reports to Sentry when anything is unretired — and never throws', async () => {
    h.countRows = [{ rules: 2, watches: 5 }];
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const remaining = await checkLegacyAlertingRetired();
    expect(remaining).toEqual({ configPolicyAlertRules: 2, configPolicyMonitoringWatches: 5 });
    expect(err).toHaveBeenCalledWith(expect.stringContaining('2 config_policy_alert_rules'));
    expect(h.captureException).toHaveBeenCalledWith(expect.any(LegacyAlertingUnretiredError), undefined, expect.objectContaining({ area: 'legacy_alerting_unretired' }));
  });
});

// Exercise the generated SQL as well as the sweep order: mocks alone cannot
// distinguish active rows, a different partner, or built-in standalone rules.
describe('retirement source selection', () => {
  it('limits standalone rules to non-built-in templates', async () => {
    await listPartnersWithUnretiredLegacyAlerting();
    const query = new PgDialect().sqlToQuery(h.execute.mock.calls[0]![0]);
    expect(query.sql).toMatch(/JOIN alert_templates t ON t.id = ar.template_id AND t.is_built_in = false/);
  });
  it('scopes both inactive rule and watch queries by owner and unretired state', async () => {
    await listInactivePolicyLegacySources('partner-owner');
    const query = new PgDialect().sqlToQuery(h.execute.mock.calls[0]![0]);
    expect(query.params).toEqual(['partner-owner', 'partner-owner']);
    expect(query.sql.match(/cp.status <> 'active'/g)).toHaveLength(2);
    expect(query.sql).toContain('r.retired_at IS NULL');
    expect(query.sql).toContain('w.retired_at IS NULL');
    expect(query.sql.match(/COALESCE\(cp.partner_id, o.partner_id\) = /g)).toHaveLength(2);
  });
});
