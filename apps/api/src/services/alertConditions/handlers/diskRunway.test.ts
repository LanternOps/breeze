import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ select: vi.fn(), predicates: [] as unknown[] }));
vi.mock('../../../db', () => ({ db: { select: mocks.select } }));

import { addDays } from '../../volumeForecast';
import { diskRunwayHandler, runWithDiskRunwayDay } from './diskRunway';

const DEVICE = '11111111-1111-4111-8111-111111111111';
const DAY = '2027-03-01';
const condition = { type: 'disk_runway', withinDays: 30 };

type Row = {
  id: string;
  volumeKey: string;
  mountPoint: unknown;
  forecastState: unknown;
  projectedFullOn: unknown;
  earliestFullOn: unknown;
  forecastUsesEstimated: unknown;
  forecastComputedFor: unknown;
  paceBytesPerDay: unknown;
};

function rows(result: Row[]) {
  mocks.select.mockImplementationOnce(() => ({
    from: () => ({
      where: (p: unknown) => {
        mocks.predicates.push(p);
        return { orderBy: async () => result };
      },
    }),
  }));
}

function vol(mountPoint: string, o: Partial<Row> & { inDays?: number } = {}): Row {
  const computedFor = (o.forecastComputedFor ?? DAY) as string;
  const { inDays, ...rest } = o;
  return {
    id: `vol-${mountPoint}`,
    volumeKey: `key-${mountPoint.toLowerCase()}`,
    mountPoint,
    forecastState: 'growing',
    projectedFullOn: addDays(computedFor, inDays ?? 21),
    earliestFullOn: addDays(computedFor, Math.max(0, (inDays ?? 21) - 5)),
    forecastUsesEstimated: false,
    forecastComputedFor: computedFor,
    paceBytesPerDay: 1_000_000_000,
    ...rest,
  };
}

const evaluateOn = (day: string) => runWithDiskRunwayDay(day, () => diskRunwayHandler.evaluate(condition, DEVICE));

beforeEach(() => {
  mocks.select.mockReset();
  mocks.predicates = [];
});
afterEach(() => vi.useRealTimers());

describe('diskRunwayHandler (#13090)', () => {
  it('reports one subject per forecast volume, keyed by volume_key', async () => {
    rows([vol('D:'), vol('E:', { inDays: 90 }), vol('F:', { forecastState: 'stable', projectedFullOn: null, earliestFullOn: null })]);
    const r = await evaluateOn(DAY);
    expect(r.subjects!.map((s) => [s.subjectKey, s.status])).toEqual([
      ['key-d:', 'breaching'], ['key-e:', 'recovered'], ['key-f:', 'recovered'],
    ]);
    expect(r.subjects![0]!.context).toEqual({
      source: 'disk_runway',
      subjectKey: 'key-d:',
      volumeId: 'vol-D:',
      mountPoint: 'D:',
      projectedFullOn: '2027-03-22',
      earliestFullOn: '2027-03-17',
      daysUntilFull: 21,
      withinDays: 30,
      paceBytesPerDay: 1_000_000_000,
      forecastState: 'growing',
      computedFor: DAY,
    });
    expect(r.subjects![0]!.actualValue).toBe(21);
    expect(r.subjects!.map((s) => s.description)).toEqual([
      'D: is projected to fill in 21 days',
      'E: is no longer projected to fill within 30 days',
      'F: is no longer projected to fill within 30 days',
    ]);
    expect([r.passed, r.dataAvailable]).toEqual([true, true]);
  });

  it('two qualifying volumes give two breaching subjects', async () => {
    rows([vol('C:', { inDays: 10 }), vol('D:', { inDays: 20 })]);
    const r = await evaluateOn(DAY);
    expect(r.subjects!.map((s) => [s.subjectKey, s.status, s.actualValue])).toEqual([
      ['key-c:', 'breaching', 10], ['key-d:', 'breaching', 20],
    ]);
  });

  it('a projection on or before the day reads "today"', async () => {
    rows([vol('D:', { inDays: -2 })]);
    const r = await evaluateOn(DAY);
    expect(r.subjects![0]).toMatchObject({ status: 'breaching', description: 'D: is projected to fill today', actualValue: -2 });
  });

  it('passes the stored mount point through unchanged', async () => {
    rows([vol('C:\\'), vol('/var/lib/data')]);
    const r = await evaluateOn(DAY);
    expect(r.subjects!.map((s) => s.context!.mountPoint)).toEqual(['C:\\', '/var/lib/data']);
  });

  it('holds between N + 1 and N + 7 and on estimated history', async () => {
    rows([vol('D:', { inDays: 33 }), vol('E:', { inDays: 5, forecastUsesEstimated: true })]);
    const r = await evaluateOn(DAY);
    expect(r.subjects!.map((s) => s.status)).toEqual(['unknown', 'unknown']);
    expect(r.passed).toBe(false);
  });

  it('counts from the day it is handed, not the wall clock', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-03-09T12:00:00Z'));
    // Computed yesterday for 31 days out: 30 days from the handed day, breaching.
    rows([vol('D:', { forecastComputedFor: '2027-02-28', inDays: 31 })]);
    const r = await evaluateOn(DAY);
    expect(r.subjects![0]).toMatchObject({ status: 'breaching', actualValue: 30 });
  });

  it('reports no subject for a forecast more than seven days old (the sweep retires its alert)', async () => {
    rows([vol('D:', { forecastComputedFor: addDays(DAY, -8) }), vol('E:', { forecastComputedFor: addDays(DAY, -7) })]);
    const r = await evaluateOn(DAY);
    expect(r.subjects!.map((s) => s.subjectKey)).toEqual(['key-e:']);
  });

  it('outside a nightly pass (the monitor test route) counts from the current UTC day', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-03-01T23:59:00Z'));
    rows([vol('D:', { inDays: 21 })]);
    const r = await diskRunwayHandler.evaluate(condition, DEVICE);
    expect(r.subjects![0]).toMatchObject({ status: 'breaching', actualValue: 21 });
  });

  it('a device with no forecast rows reports no subjects and no data', async () => {
    rows([]);
    expect(await evaluateOn(DAY)).toMatchObject({ passed: false, dataAvailable: false, subjects: [] });
  });

  it.each([
    ['a Date instead of a day string', { projectedFullOn: new Date('2027-03-22T00:00:00Z') }],
    ['a day that is not a calendar day', { projectedFullOn: '2027-02-30' }],
    ['an estimated flag that is not a boolean', { forecastUsesEstimated: 'false' }],
    ['a state it does not know', { forecastState: 'shrinking' }],
    ['a mount point that is not a string', { mountPoint: null }],
  ])('throws on %s, so the device fails and nothing opens or closes', async (_name, patch) => {
    rows([vol('D:', patch as Partial<Row>)]);
    await expect(evaluateOn(DAY)).rejects.toThrow();
  });

  it('rejects a bad condition before reading anything', async () => {
    await expect(runWithDiskRunwayDay(DAY, () => diskRunwayHandler.evaluate({ type: 'disk_runway', withinDays: 0 }, DEVICE)))
      .rejects.toThrow();
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it('validate names the bad path', () => {
    expect(diskRunwayHandler.validate({ type: 'disk_runway', withinDays: 0 }, 'conditions'))
      .toEqual([expect.stringContaining('conditions.withinDays')]);
    expect(diskRunwayHandler.validate({ type: 'disk_runway', withinDays: 30 }, 'conditions')).toEqual([]);
  });
});
