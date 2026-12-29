import { useTranslation } from 'react-i18next';
import { PRINTER_THRESHOLDS, type PrinterSupplyView } from '@breeze/shared';

const COLORANT_TAGS: ReadonlyArray<[string, string]> = [
  ['black', 'K'],
  ['cyan', 'C'],
  ['magenta', 'M'],
  ['yellow', 'Y'],
];

/** A short tag for the supply: K/C/M/Y for the process colours, else the label's initials. */
export function supplyTag(supply: PrinterSupplyView): string {
  const colorant = supply.colorant?.toLowerCase() ?? '';
  for (const [name, tag] of COLORANT_TAGS) {
    if (colorant.includes(name)) return tag;
  }
  const initials = supply.label
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0]!.toUpperCase())
    .join('');
  return initials || '?';
}

/**
 * One supply as a small level bar with its tag. A printer that only reports
 * "some remaining" or an unknown level gets text instead of a bar, because a
 * bar would claim a number the printer never gave.
 */
export function MiniSupplyBar({ supply }: { supply: PrinterSupplyView }) {
  const { t } = useTranslation('monitoring');
  const tag = supplyTag(supply);

  if (supply.levelState !== 'numeric' || supply.percent === null) {
    const text = supply.levelState === 'ok' ? t('printers.supply.ok') : t('printers.supply.unknown');
    return (
      <span className="inline-flex items-center gap-1 text-xs" title={`${supply.label}: ${text}`}>
        <span className="font-semibold text-muted-foreground">{tag}</span>
        <span className="text-muted-foreground">{text}</span>
      </span>
    );
  }

  const percent = Math.max(0, Math.min(100, supply.percent));
  const label = supply.kind === 'receptacle'
    ? `${supply.label}: ${t('printers.supply.spaceLeft', { percent })}`
    : t('printers.supply.level', { label: supply.label, percent });
  const low = percent <= PRINTER_THRESHOLDS.lowPercent;

  return (
    <span
      className="inline-flex items-center gap-1 text-xs"
      role="img"
      title={label}
      aria-label={label}
      data-testid="mini-supply-bar"
    >
      <span className="w-3 font-semibold text-muted-foreground">{tag}</span>
      <span className="relative h-2 w-10 overflow-hidden rounded-full bg-muted">
        <span
          className={`absolute inset-y-0 left-0 rounded-full ${low ? 'bg-warning' : 'bg-primary'}`}
          style={{ width: `${percent}%` }}
          data-testid="mini-supply-fill"
        />
      </span>
    </span>
  );
}

export default MiniSupplyBar;
