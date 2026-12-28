// Pure RFC 3805 / HOST-RESOURCES-MIB decoding for printers, shared by the web
// Health card (which reads a live `collection`) and the API ingest writer
// (which reads stored metric rows). Browser-safe: no Node imports.

export const PRINTER_OIDS = {
  deviceStatus: '1.3.6.1.2.1.25.3.2.1.5',
  printerStatus: '1.3.6.1.2.1.25.3.5.1.1',
  detectedErrorState: '1.3.6.1.2.1.25.3.5.1.2',
  serialNumber: '1.3.6.1.2.1.43.5.1.1.17',
  lifeCount: '1.3.6.1.2.1.43.10.2.1.4',
  suppliesType: '1.3.6.1.2.1.43.11.1.1.5',
  suppliesDescription: '1.3.6.1.2.1.43.11.1.1.6',
  suppliesMaxCapacity: '1.3.6.1.2.1.43.11.1.1.8',
  suppliesLevel: '1.3.6.1.2.1.43.11.1.1.9',
  colorantValue: '1.3.6.1.2.1.43.12.1.1.4',
} as const;

// hrPrinterStatus (1.3.6.1.2.1.25.3.5.1.1), RFC 2790.
export const HR_PRINTER_STATUS: Record<number, string> = {
  1: 'other', 2: 'unknown', 3: 'idle', 4: 'printing', 5: 'warmup',
};

// hrDeviceStatus (1.3.6.1.2.1.25.3.2.1.5), RFC 2790.
export const HR_DEVICE_STATUS: Record<number, string> = {
  1: 'unknown', 2: 'running', 3: 'warning', 4: 'testing', 5: 'down',
};

// hrPrinterDetectedErrorState (1.3.6.1.2.1.25.3.5.1.2) is an OCTET STRING of
// BITS: bit 0 is the MOST significant bit of the first byte.
export const PRINTER_ERROR_BITS = [
  'lowPaper', 'noPaper', 'lowToner', 'noToner', 'doorOpen', 'jammed', 'offline', 'serviceRequested',
  'inputTrayMissing', 'outputTrayMissing', 'markerSupplyMissing', 'outputNearFull', 'outputFull',
  'inputTrayEmpty', 'overduePreventMaint',
] as const;

export type PrinterMetricRow = { baseOid: string; instance: string; value: string | null };
export type SupplyLevelState = 'numeric' | 'ok' | 'unknown';
export type SupplyKind = 'consumable' | 'receptacle';

export interface DecodedSupply {
  instance: string;
  supplyType: number | null;
  description: string | null;
  colorant: string | null;
  level: number | null;
  maxCapacity: number | null;
}

export interface DecodedPrinterPoll {
  serialNumber: string | null;
  lifeCount: number | null;
  lifeCountInstance: string | null;
  detectedErrorState: string | null;
  supplies: DecodedSupply[];
}

const MAX_INSTANCE_LENGTH = 200;

function toInt(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value.trim() === '') return null;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : null;
}

/** Removes NUL and other C0 control characters, trims, clips; empty becomes null. */
function cleanText(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max).trim();
  return cleaned === '' ? null : cleaned;
}

/**
 * Decodes one printer poll from stored metric rows. Supplies are joined across
 * the OIDs BY INSTANCE INDEX, never by position. Raw values are kept: negative
 * RFC 3805 sentinels are returned as they are. Returns null when the poll holds
 * no level and no page count.
 */
export function decodePrinterPoll(rows: readonly PrinterMetricRow[]): DecodedPrinterPoll | null {
  const byOid = (baseOid: string) => rows.filter((r) => r.baseOid === baseOid);
  const index = (baseOid: string) => new Map(byOid(baseOid).map((r) => [r.instance, r.value]));

  const levelRows = byOid(PRINTER_OIDS.suppliesLevel);
  const countRows = byOid(PRINTER_OIDS.lifeCount);
  if (![...levelRows, ...countRows].some((r) => r.value !== null)) return null;

  const types = index(PRINTER_OIDS.suppliesType);
  const descriptions = index(PRINTER_OIDS.suppliesDescription);
  const capacities = index(PRINTER_OIDS.suppliesMaxCapacity);
  const colorants = index(PRINTER_OIDS.colorantValue);

  const supplies: DecodedSupply[] = [];
  for (const row of levelRows) {
    if (row.instance.length > MAX_INSTANCE_LENGTH) continue;
    supplies.push({
      instance: row.instance,
      supplyType: toInt(types.get(row.instance)),
      description: cleanText(descriptions.get(row.instance), 255),
      colorant: cleanText(colorants.get(row.instance), 64),
      level: toInt(row.value),
      maxCapacity: toInt(capacities.get(row.instance)),
    });
  }

  let lifeCount: number | null = null;
  let lifeCountInstance: string | null = null;
  for (const row of countRows) {
    const n = toInt(row.value);
    if (n !== null && n >= 0) {
      lifeCount = n;
      lifeCountInstance = row.instance;
      break;
    }
  }

  const firstText = (baseOid: string, max: number): string | null => {
    for (const row of byOid(baseOid)) {
      const text = cleanText(row.value, max);
      if (text !== null) return text;
    }
    return null;
  };

  return {
    serialNumber: firstText(PRINTER_OIDS.serialNumber, 128),
    lifeCount,
    lifeCountInstance,
    detectedErrorState: firstText(PRINTER_OIDS.detectedErrorState, 64),
    supplies,
  };
}

// RFC 3805 encodes "other"/"unknown"/"some remaining" as -1/-2/-3 on the level
// and -1/-2 on the capacity. Only -3 ("some remaining") is a usable statement.
export function supplyLevelState(level: number | null, maxCapacity: number | null): SupplyLevelState {
  if (level !== null && maxCapacity !== null && level >= 0 && maxCapacity > 0) return 'numeric';
  if (level === -3) return 'ok';
  return 'unknown';
}

export function supplyPercent(level: number | null, maxCapacity: number | null): number | null {
  if (supplyLevelState(level, maxCapacity) !== 'numeric') return null;
  return Math.max(0, Math.min(100, Math.round((level! / maxCapacity!) * 100)));
}

// waste toner, waste ink, waste wax, waste water, waste paper
const RECEPTACLE_TYPES: ReadonlySet<number> = new Set([4, 8, 14, 24, 26]);

export function supplyKind(supplyType: number | null): SupplyKind {
  return supplyType !== null && RECEPTACLE_TYPES.has(supplyType) ? 'receptacle' : 'consumable';
}

// IANA-PRINTER-MIB PrtMarkerSuppliesTypeTC (1 other and 2 unknown carry no name).
const SUPPLY_TYPE_NAMES: Record<number, string> = {
  3: 'toner',
  4: 'wasteToner',
  5: 'ink',
  6: 'inkCartridge',
  7: 'inkRibbon',
  8: 'wasteInk',
  9: 'opc',
  10: 'developer',
  11: 'fuserOil',
  12: 'solidWax',
  13: 'ribbonWax',
  14: 'wasteWax',
  15: 'fuser',
  16: 'coronaWire',
  17: 'fuserOilWick',
  18: 'cleanerUnit',
  19: 'fuserCleaningPad',
  20: 'transferUnit',
  21: 'tonerCartridge',
  22: 'fuserOiler',
  23: 'water',
  24: 'wasteWater',
  25: 'glueWaterAdditive',
  26: 'wastePaper',
  27: 'bindingSupply',
  28: 'bandingSupply',
  29: 'stitchingWire',
  30: 'shrinkWrap',
  31: 'paperWrap',
  32: 'staples',
  33: 'inserts',
  34: 'covers',
};

export function supplyTypeName(supplyType: number | null): string | null {
  return supplyType === null ? null : (SUPPLY_TYPE_NAMES[supplyType] ?? null);
}

export function supplyLabel(s: Pick<DecodedSupply, 'instance' | 'supplyType' | 'description' | 'colorant'>): string {
  return s.description ?? s.colorant ?? supplyTypeName(s.supplyType) ?? `Supply ${s.instance}`;
}

/** Decodes the BITS octet string; tolerates hex ("0x0C", "0c 00") and a decimal byte. */
export function decodeErrorState(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (trimmed === '') return [];

  let bytes: number[] | null = null;
  const hex = trimmed.replace(/^0x/i, '').replace(/\s+/g, '');
  if (/^[0-9a-f]+$/i.test(hex) && (/^0x/i.test(trimmed) || /\s/.test(trimmed) || /[a-f]/i.test(hex))) {
    const padded = hex.length % 2 === 1 ? `0${hex}` : hex;
    bytes = [];
    for (let i = 0; i < padded.length; i += 2) bytes.push(Number.parseInt(padded.slice(i, i + 2), 16));
  } else if (/^\d+$/.test(trimmed)) {
    // A plain decimal is a single byte from a legacy agent's integer parse.
    const n = Number.parseInt(trimmed, 10);
    bytes = n <= 0xff ? [n] : [(n >> 8) & 0xff, n & 0xff];
  }
  if (bytes === null) return [];

  const set: string[] = [];
  PRINTER_ERROR_BITS.forEach((name, bit) => {
    const byte = bytes![bit >> 3];
    if (byte !== undefined && (byte & (0x80 >> (bit & 7))) !== 0) set.push(name);
  });
  return set;
}

