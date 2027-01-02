import { beforeEach, describe, expect, it, vi } from 'vitest';

const { testRegexBounded, publishEvent, selectResults, inserted } = vi.hoisted(() => ({
  testRegexBounded: vi.fn(),
  publishEvent: vi.fn(async (..._args: unknown[]) => 'event-1'),
  selectResults: [] as unknown[][],
  inserted: [] as Array<Record<string, unknown>>,
}));

vi.mock('@breeze/shared/validators', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@breeze/shared/validators')>()),
  testRegexBounded,
}));
vi.mock('./eventBus', () => ({ publishEvent }));
vi.mock('../db', () => {
  const chain = () => {
    const c: Record<string, unknown> = {};
    for (const k of ['from', 'where', 'orderBy']) c[k] = () => c;
    c.limit = async () => selectResults.shift() ?? [];
    return c;
  };
  return {
    db: {
      select: vi.fn(() => chain()),
      insert: vi.fn(() => ({
        values: (values: Record<string, unknown>) => {
          inserted.push(values);
          return { returning: async () => [{ id: `result-${inserted.length}`, ...values }] };
        },
      })),
    },
  };
});

import { evaluateLatestAuditPolicyForDevice } from './auditBaselineService';

const GOOD = { logon: 'success', logoff: 'success', policy: 'on' };
const FAILING = { ...GOOD, logon: 'none', logoff: 'none' };

/** One pass; the previous row is the one the pass before it wrote. */
async function pass(settings: Record<string, unknown>, collectedAt = new Date()) {
  const rows = inserted.length;
  const events = publishEvent.mock.calls.length;
  selectResults.push(
    [{ id: 'state-1', orgId: 'org-1', deviceId: 'device-1', osType: 'windows', settings, collectedAt }],
    [{
      id: 'baseline-1', orgId: 'org-1', osType: 'windows',
      settings: {
        logon: { op: 'in', values: ['success', 'failure'] },
        logoff: 'success',
        policy: { op: 'regex', value: '^on$' },
      },
    }],
    inserted.slice(-1),
  );
  await evaluateLatestAuditPolicyForDevice('device-1');
  selectResults.length = 0;
  expect(inserted).toHaveLength(rows + 1);
  return publishEvent.mock.calls.slice(events).map(([type]) => type);
}

describe('compliance.audit_deviation is published for new drift only', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    testRegexBounded.mockReset().mockReturnValue({ status: 'done', matches: [true], elapsedMs: 1 });
    publishEvent.mockClear();
    selectResults.length = 0;
    inserted.length = 0;
  });

  it('publishes the first failure and not an unchanged repeat, and records both', async () => {
    expect(await pass(FAILING)).toEqual(['compliance.audit_deviation']);
    expect(await pass(FAILING)).toEqual([]);
    expect(inserted[1]).toMatchObject({ compliant: false, score: 33, deviations: inserted[0]!.deviations });
  });

  it('ignores the order of stored deviations and of their keys', async () => {
    await pass(FAILING);
    const reverseKeys = (value: object) => Object.fromEntries(Object.entries(value).reverse());
    inserted[0]!.deviations = (inserted[0]!.deviations as Array<{ expected: unknown }>)
      .map((d) => reverseKeys({ ...d, expected: typeof d.expected === 'object' ? reverseKeys(d.expected!) : d.expected }))
      .reverse();
    expect(await pass(FAILING)).toEqual([]);
  });

  it.each([
    ['another setting drifts', { ...FAILING, logoff: 'success' }],
    ['a drifted setting has another value', { ...FAILING, logoff: 'failure' }],
    ['a drifted setting goes missing', { logon: 'none', policy: 'on' }],
  ])('publishes when %s', async (_label, changed) => {
    await pass(FAILING);
    expect(await pass(changed)).toEqual(['compliance.audit_deviation']);
  });

  it('publishes the same failure again after a recovery', async () => {
    await pass(FAILING);
    expect(await pass(GOOD)).toEqual(['compliance.audit_remediated']);
    expect(await pass(FAILING)).toEqual(['compliance.audit_deviation']);
  });

  it('publishes nothing when a rule next to the same drift stops or starts running', async () => {
    await pass(FAILING);
    testRegexBounded.mockReturnValueOnce({ status: 'timeout' });
    expect(await pass(FAILING)).toEqual([]);
    expect(inserted[1]!.deviations).toContainEqual(expect.objectContaining({ reason: 'not_evaluated' }));
    expect(await pass(FAILING)).toEqual([]);
  });

  it('publishes the first drift seen after a first pass in which a rule could not run', async () => {
    testRegexBounded.mockReturnValueOnce({ status: 'timeout' });
    expect(await pass(GOOD)).toEqual([]);
    expect(inserted[0]!.compliant).toBe(false);
    expect(await pass(FAILING)).toEqual(['compliance.audit_deviation']);
  });

  it('does not depend on the clock of the agent', async () => {
    const slow = new Date('2001-01-01T00:00:00Z');
    expect(await pass(FAILING, slow)).toEqual(['compliance.audit_deviation']);
    expect(await pass(FAILING, slow)).toEqual([]);
    expect(await pass({ ...FAILING, logoff: 'failure' }, slow)).toEqual(['compliance.audit_deviation']);
  });

  it('keeps the row of a failed publish and does not publish that failure again', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    publishEvent.mockRejectedValueOnce(new Error('event not stored'));
    expect(await pass(FAILING)).toEqual(['compliance.audit_deviation']);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('publishEvent failed'), expect.any(Error));
    expect(await pass(FAILING)).toEqual([]);
    error.mockRestore();
  });
});
