import { describe, expect, it, vi } from 'vitest';
vi.mock('../../db', () => ({ db: { transaction: vi.fn() }, withDbTransaction: vi.fn() }));
import { hardwareHealthSnapshotSchema } from '@breeze/shared';
import { reduceSnapshot, type ComponentRow } from './ingest';

const device = { id: '11111111-1111-4111-8111-111111111111', orgId: '22222222-2222-4222-8222-222222222222' };
type Tool = 'storcli' | 'perccli' | 'megacli' | 'omreport' | 'ssacli';
/** One controller as a tool of the family reports it; the component keys start with the tool. */
const array = (tool: Tool, state: string, { id = '0', serial = 'SN1' as string | null } = {}) => [
  { componentKey: `${tool}:c${id}`, componentType: 'controller', source: tool, name: 'PERC H740P', serial, state: 'ok' },
  { componentKey: `${tool}:c${id}:v1`, componentType: 'virtual_disk', parentKey: `${tool}:c${id}`, source: tool, name: 'VD 1', state },
];
const ok = (source: Tool) => ({ source, status: 'ok', complete: true });
const refused = 'tool skipped: C:\\storcli\\storcli64.exe can be changed by other users';

let seq = 0;
function step(rows: ComponentRow[], sources: unknown[], components: unknown[]) {
  seq++;
  const at = new Date(Date.UTC(2026, 11, 26, 11, seq * 10));
  return reduceSnapshot(rows, device, hardwareHealthSnapshotSchema.parse({
    snapshotId: `33333333-3333-4333-8333-${String(seq).padStart(12, '0')}`, sequence: seq, collectedAt: at.toISOString(),
    agentVersion: '1', pollIntervalMinutes: 10, diskHealthIntervalMinutes: 60, tiersRun: ['raid'], sources, components,
  }), at);
}
const critical = () => step([], [ok('storcli')], array('storcli', 'degraded'));
const staleKeys = (rows: ComponentRow[]) => rows.filter((row) => row.stale).map((row) => row.componentKey);

describe('a controller that another tool of the same family reads now', () => {
  it.each(['superseded', 'unavailable'])('counts once, under the new tool, when the old one is %s', (status) => {
    const before = critical();
    expect(before.health).toBe('critical');
    const after = step(before.rows, [{ source: 'storcli', status }, ok('perccli')], array('perccli', 'optimal'));
    expect(after.health).toBe('ok');
    expect(after.summary.counts).toEqual({ 'controller:ok': 1, 'virtual_disk:ok': 1 });
    expect(after.summary.controllerNames).toEqual(['PERC H740P']);
    expect(staleKeys(after.rows)).toEqual(['storcli:c0', 'storcli:c0:v1']);
    expect(after.events.filter((event) => event.eventType === 'stale').map((event) => event.componentKey)).toEqual(['storcli:c0', 'storcli:c0:v1']);

    const next = step(after.rows, [{ source: 'storcli', status }, ok('perccli')], array('perccli', 'optimal'));
    expect(next.events).toEqual([]);
    const back = step(next.rows, [ok('storcli'), { source: 'perccli', status: 'superseded' }], array('storcli', 'degraded'));
    expect(back.health).toBe('critical');
    expect(staleKeys(back.rows)).toEqual(['perccli:c0', 'perccli:c0:v1']);
  });

  it('counts a fault that the new tool reports, too', () => {
    const after = step(critical().rows, [{ source: 'storcli', status: 'superseded' }, ok('perccli')], array('perccli', 'degraded'));
    expect(after.health).toBe('critical');
    expect(after.summary.counts).toEqual({ 'controller:ok': 1, 'virtual_disk:critical': 1 });
  });

  it('is matched by number when the new tool reports as many controllers without serial numbers', () => {
    const before = step([], [ok('storcli')], [...array('storcli', 'optimal'), ...array('storcli', 'degraded', { id: '1', serial: 'SN2' })]);
    const after = step(before.rows, [{ source: 'storcli', status: 'unavailable' }, ok('omreport')], [
      ...array('omreport', 'optimal', { serial: null }), ...array('omreport', 'degraded', { id: '1', serial: null }),
    ]);
    expect(after.health).toBe('critical');
    expect(after.summary.counts).toEqual({ 'controller:ok': 2, 'virtual_disk:ok': 1, 'virtual_disk:critical': 1 });
  });

  it('is matched without a serial number when one of the tools reports none', () => {
    const before = step([], [ok('omreport')], array('omreport', 'degraded', { serial: null }));
    const after = step(before.rows, [ok('storcli'), { source: 'omreport', status: 'superseded' }], array('storcli', 'optimal'));
    expect(after.health).toBe('ok');
  });
});

describe('the last known state stays', () => {
  it.each(['failed', 'backing_off'])('while the tool is %s', (status) => {
    let result = critical();
    for (let i = 0; i < 3; i++) result = step(result.rows, [{ source: 'storcli', status, error: refused }, { source: 'perccli', status: 'unavailable' }], []);
    expect(result.health).toBe('critical');
    expect(result.collectorHealth).toBe('warning');
    expect(staleKeys(result.rows)).toEqual([]);
  });

  it.each([
    ['fails', { source: 'perccli', status: 'failed', error: 'timeout' }, []],
    ['answers in part', { source: 'perccli', status: 'ok', complete: false }, array('perccli', 'optimal')],
    ['finds no controller', { source: 'perccli', status: 'ok', complete: true }, []],
  ])('while the tool that takes over %s', (_name, successor, components) => {
    const after = step(critical().rows, [{ source: 'storcli', status: 'superseded' }, successor], components);
    expect(after.health).toBe('critical');
    expect(staleKeys(after.rows)).toEqual([]);
  });

  it('of a controller that the new tool does not report', () => {
    const second = array('storcli', 'degraded', { id: '1', serial: 'SN2' });
    const before = step([], [ok('storcli')], [...array('storcli', 'optimal'), ...second]);
    const after = step(before.rows, [{ source: 'storcli', status: 'superseded' }, ok('perccli')], array('perccli', 'optimal'));
    expect(after.health).toBe('critical');
    expect(staleKeys(after.rows)).toEqual(['storcli:c0', 'storcli:c0:v1']);
  });

  it.each([
    ['the new tool names no serial number', 'SN', null],
    ['the old tool named none', null, 'SN'],
    ['neither tool names one', null, null],
  ])('of two controllers when the new tool reports only one and %s', (_name, old, now) => {
    const serial = (prefix: string | null, n: number) => prefix && `${prefix}${n}`;
    const before = step([], [ok('storcli')], [
      ...array('storcli', 'optimal', { serial: serial(old, 1) }), ...array('storcli', 'degraded', { id: '1', serial: serial(old, 2) }),
    ]);
    const after = step(before.rows, [{ source: 'storcli', status: 'unavailable' }, ok('omreport')], array('omreport', 'optimal', { serial: serial(now, 1) }));
    expect(after.health).toBe('critical');
    expect(staleKeys(after.rows)).toEqual([]);
  });

  it('of a controller whose serial number is not the one of the new tool, also when another one has none', () => {
    const before = step([], [ok('storcli')], [...array('storcli', 'optimal'), ...array('storcli', 'degraded', { id: '1', serial: 'SN2' })]);
    const after = step(before.rows, [{ source: 'storcli', status: 'superseded' }, ok('perccli')], [
      ...array('perccli', 'optimal'), ...array('perccli', 'optimal', { id: '1', serial: 'SN3' }),
    ]);
    expect(after.health).toBe('critical');
    expect(staleKeys(after.rows)).toEqual(['storcli:c0', 'storcli:c0:v1']);
  });

  it('of an array whose controller the old tool never named', () => {
    const before = step([], [ok('storcli')], array('storcli', 'degraded').slice(1));
    const after = step(before.rows, [{ source: 'storcli', status: 'superseded' }, ok('perccli')], array('perccli', 'optimal'));
    expect(after.health).toBe('critical');
    expect(staleKeys(after.rows)).toEqual([]);
  });

  it('of a controller of another family', () => {
    const before = step([], [ok('ssacli')], array('ssacli', 'degraded'));
    const after = step(before.rows, [{ source: 'ssacli', status: 'unavailable' }, ok('perccli')], array('perccli', 'optimal'));
    expect(after.health).toBe('critical');
  });
});
