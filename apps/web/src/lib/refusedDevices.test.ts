import { describe, expect, it } from 'vitest';
import { summarizeBulkCommandFailures } from '@/services/deviceActions';
import { namedRefusals } from './refusedDevices';

const names = (n: number, of: (i: number) => string) => Array.from({ length: n }, (_, i) => of(i + 1));
const group = (reason: string, devices: string[]) => ({ names: devices, sentence: (shown: string) => `${shown} (${reason})` });

describe('namedRefusals', () => {
  it('names up to three devices for each reason and counts the rest', () => {
    expect(namedRefusals([group('removed', names(7, (i) => `ws-${i}`)), group('denied', names(2, (i) => `pc-${i}`))]))
      .toBe('ws-1, ws-2, ws-3 and 4 more (removed); pc-1, pc-2 (denied)');
  });

  it('names fewer for each reason when long names would make the message higher than a phone', () => {
    const long = (at: string) => names(7, (i) => `FRONTDESK-01 (Customer ${at}${i} with a name)`);
    const said = namedRefusals([group('removed', long('A')), group('denied', long('B')), group('old', long('C'))]);
    expect(said).toContain('FRONTDESK-01 (Customer A1 with a name)');
    expect(said).toContain('and 5 more (old)');
    expect(said).not.toContain('Customer A3');
  });

  it('names one even when that one is longer than the room', () => {
    expect(namedRefusals([group('removed', ['x'.repeat(300), 'y'])])).toBe(`${'x'.repeat(300)} and 1 more (removed)`);
  });

  it('counts the names of all reasons of a command together', () => {
    const codes = ['TARGET_NOT_FOUND', 'SITE_ACCESS_DENIED', 'DECOMMISSIONED'];
    const failed = codes.flatMap((code) => names(7, (i) => `${code}-${i}`).map((deviceId) => ({ deviceId, code })));
    const said = summarizeBulkCommandFailures(failed as never, (id) => `FRONTDESK-01 (${id.slice(0, 5)}${id.slice(-2)} with a name)`);
    expect(said.match(/and \d more/g)).toEqual(['and 5 more', 'and 5 more', 'and 5 more']);
  });
});
