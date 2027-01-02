import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import { MissingValue } from '../shared/states/MissingValue';
import type { LineLook, RankedLine } from './manyLines';

const figure = (value: number) => formatNumber(value, { notation: 'compact', maximumSignificantDigits: 3 });

/** The legend of a chart with more lines than colours: every line with its average, and a switch for each. */
export function LineSwitches({ title, lines, drawn, onToggle }: {
  title: string;
  lines: readonly RankedLine[];
  drawn: ReadonlyArray<LineLook & { key: string }>;
  onToggle(key: string): void;
}) {
  const { t } = useTranslation('reports');
  const looks = new Map(drawn.map((line) => [line.key, line]));
  return (
    <div className="mt-3 text-xs text-muted-foreground">
      <p role="status">{t('analytics.chartWidget.linesShown', { shown: formatNumber(drawn.length), total: formatNumber(lines.length) })}</p>
      <p>{t('analytics.chartWidget.linesAverage')}</p>
      <fieldset className="mt-2 max-h-64 overflow-y-auto print:max-h-none">
        <legend className="sr-only">{t('analytics.chartWidget.linesOf', { title })}</legend>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-x-4">
          {lines.map((line) => {
            const look = looks.get(line.key);
            return (
              <label key={line.key} className="flex min-h-7 cursor-pointer py-0.5 items-center gap-1.5 rounded-sm px-1 hover:bg-muted has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-ring">
                <input
                  type="checkbox"
                  checked={look !== undefined}
                  onChange={() => onToggle(line.key)}
                  className="h-3.5 w-3.5 shrink-0 rounded border-border focus:ring-0 focus:ring-offset-0"
                  data-testid={`chart-line-${line.key}`}
                />
                <svg aria-hidden="true" width="28" height="8" className="shrink-0">
                  {look && <line x1="0" y1="4" x2="28" y2="4" stroke={look.color} strokeWidth="3" strokeDasharray={look.dash} />}
                </svg>
                <span className={look ? 'min-w-0 flex-1 break-words text-foreground' : 'min-w-0 flex-1 break-words'}>{line.label}</span>{' '}
                <span className="shrink-0 tabular-nums">{line.average === null ? <MissingValue reason="notReported" /> : figure(line.average)}</span>
              </label>
            );
          })}
        </div>
      </fieldset>
    </div>
  );
}
