/** Exact 32- and 64-bit registry numbers. A JavaScript number is exact only up to 2^53, so these stay digits. */

const BITS = { REG_DWORD: 32, REG_QWORD: 64 } as const;

export type RegistryNumberType = keyof typeof BITS;

export const registryNumberBits = (type: RegistryNumberType): number => BITS[type];

/** The number `text` spells in the given base, or null when it is none or does not fit the type. Never rounds. */
export function parseRegistryNumber(text: string, isHex: boolean, type: RegistryNumberType): bigint | null {
  const trimmed = text.trim();
  if (!(isHex ? /^(0x)?[0-9a-f]+$/i : /^[0-9]+$/).test(trimmed)) return null;
  const parsed = BigInt(isHex ? `0x${trimmed.replace(/^0x/i, '')}` : trimmed);
  return parsed < 1n << BigInt(BITS[type]) ? parsed : null;
}

/** Hexadecimal at the type's full width, with the decimal digits behind it. */
export function formatRegistryNumber(value: bigint, type: RegistryNumberType): string {
  return `0x${value.toString(16).padStart(BITS[type] / 4, '0').toUpperCase()} (${value.toString()})`;
}
