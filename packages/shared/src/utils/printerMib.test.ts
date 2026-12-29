import { describe, expect, it } from 'vitest';
import {
  PRINTER_OIDS,
  decodeErrorState,
  decodePrinterPoll,
  supplyKind,
  supplyLabel,
  supplyLevelState,
  supplyPercent,
  supplyTypeName,
  type PrinterMetricRow,
} from './printerMib';

const row = (baseOid: string, instance: string, value: string | null): PrinterMetricRow => ({ baseOid, instance, value });
const O = PRINTER_OIDS;

describe('decodePrinterPoll', () => {
  it('returns null for a poll with no printer OIDs', () => {
    expect(decodePrinterPoll([row('1.3.6.1.2.1.2.2.1.10', '1', '12345')])).toBeNull();
  });
  it('returns null when every level and count value is null', () => {
    expect(decodePrinterPoll([row(O.suppliesLevel, '1.1', null), row(O.lifeCount, '1.1', null)])).toBeNull();
  });
  it('joins supplies by instance, not by position', () => {
    const poll = decodePrinterPoll([
      row(O.suppliesLevel, '1.2', '40'), row(O.suppliesLevel, '1.1', '900'),
      row(O.suppliesMaxCapacity, '1.1', '1000'), row(O.suppliesMaxCapacity, '1.2', '100'),
      row(O.suppliesDescription, '1.1', 'Black Toner'), row(O.suppliesType, '1.1', '3'),
      row(O.colorantValue, '1.2', 'cyan'),
    ])!;
    expect(poll.supplies).toEqual([
      { instance: '1.2', supplyType: null, description: null, colorant: 'cyan', level: 40, maxCapacity: 100 },
      { instance: '1.1', supplyType: 3, description: 'Black Toner', colorant: null, level: 900, maxCapacity: 1000 },
    ]);
  });
  it('keeps negative sentinels raw', () => {
    const [s] = decodePrinterPoll([row(O.suppliesLevel, '1.1', '-3'), row(O.suppliesMaxCapacity, '1.1', '-2')])!.supplies;
    expect(s).toMatchObject({ level: -3, maxCapacity: -2 });
  });
  it('takes the first valid marker for the life count', () => {
    const poll = decodePrinterPoll([row(O.lifeCount, '1.1', '-1'), row(O.lifeCount, '1.2', '4294967295')])!;
    expect(poll).toMatchObject({ lifeCount: 4294967295, lifeCountInstance: '1.2', supplies: [] });
  });
  it('strips NUL and control characters and clips text', () => {
    const poll = decodePrinterPoll([
      row(O.suppliesLevel, '1.1', '5'), row(O.suppliesDescription, '1.1', `Cyan\u0000 Toner\u0007 ${'x'.repeat(300)}`),
      row(O.serialNumber, '1', '  VNB3K12345\u0000 '),
    ])!;
    expect(poll.supplies[0]!.description).toMatch(/^Cyan Toner x+$/);
    expect(poll.supplies[0]!.description).toHaveLength(255);
    expect(poll.serialNumber).toBe('VNB3K12345');
  });
  it('skips a supply whose instance is longer than 200 characters and keeps the rest', () => {
    const poll = decodePrinterPoll([row(O.suppliesLevel, '9.'.repeat(120), '5'), row(O.suppliesLevel, '1.1', '7')])!;
    expect(poll.supplies.map((s) => s.instance)).toEqual(['1.1']);
  });
});

describe('supply helpers', () => {
  it.each([[50, 100, 'numeric', 50], [0, 100, 'numeric', 0], [150, 100, 'numeric', 100], [-3, 100, 'ok', null],
    [-2, 100, 'unknown', null], [-1, 100, 'unknown', null], [50, -2, 'unknown', null], [50, 0, 'unknown', null],
    [null, 100, 'unknown', null]])('level %s of %s is %s / %s', (level, max, state, percent) => {
    expect(supplyLevelState(level, max)).toBe(state);
    expect(supplyPercent(level, max)).toBe(percent);
  });
  it('classifies waste containers as receptacles', () => {
    expect([4, 8, 14, 24, 26].map(supplyKind)).toEqual(Array(5).fill('receptacle'));
    expect([3, 21, 9, null].map(supplyKind)).toEqual(Array(4).fill('consumable'));
  });
  it('names IANA-PRINTER-MIB supply types', () => {
    expect(supplyTypeName(3)).toBe('toner');
    expect(supplyTypeName(21)).toBe('tonerCartridge');
    expect(supplyTypeName(34)).toBe('covers');
    expect([1, 2, null].map(supplyTypeName)).toEqual([null, null, null]);
  });
  it('labels by description, colorant, type name, then instance', () => {
    const base = { instance: '1.4', supplyType: null, description: null, colorant: null };
    expect(supplyLabel({ ...base, description: 'Black Toner', colorant: 'black', supplyType: 3 })).toBe('Black Toner');
    expect(supplyLabel({ ...base, colorant: 'black', supplyType: 3 })).toBe('black');
    expect(supplyLabel({ ...base, supplyType: 21 })).toBe('tonerCartridge');
    expect(supplyLabel(base)).toBe('Supply 1.4');
  });
});

describe('decodeErrorState', () => {
  it('decodes a hex bitmask, MSB-first per RFC 3805 BITS', () => {
    // 0x80 = bit 0 = lowPaper
    expect(decodeErrorState('0x80')).toEqual(['lowPaper']);
    // 0x24 = bits 2 and 5 = lowToner + jammed
    expect(decodeErrorState('0x24')).toEqual(['lowToner', 'jammed']);
    // Second byte: 0x0020 -> bit 10 = markerSupplyMissing
    expect(decodeErrorState('0x0020')).toEqual(['markerSupplyMissing']);
  });

  it('accepts spaced hex and a bare decimal byte', () => {
    expect(decodeErrorState('24 00')).toEqual(['lowToner', 'jammed']);
    expect(decodeErrorState('128')).toEqual(['lowPaper']);
  });

  it('returns [] for no errors, an empty value, or an unparseable one', () => {
    expect(decodeErrorState('0x00')).toEqual([]);
    expect(decodeErrorState('')).toEqual([]);
    expect(decodeErrorState(null)).toEqual([]);
    expect(decodeErrorState('not-a-bitmask')).toEqual([]);
  });
});
