import { formatNumber } from "@/lib/i18n/format";

export function formatRam(valueMb: number | null | undefined): string {
  if (valueMb === null || valueMb === undefined) return "—";
  const gb = valueMb / 1024;
  return gb >= 1
    ? `${formatNumber(gb, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} GB`
    : `${formatNumber(valueMb)} MB`;
}

export function formatDisk(valueGb: number | null | undefined): string {
  if (valueGb === null || valueGb === undefined) return "—";
  if (valueGb >= 1024)
    return `${formatNumber(valueGb / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} TB`;
  return `${formatNumber(valueGb, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} GB`;
}
