import { useId, type MouseEvent as ReactMouseEvent } from 'react';
import { CalendarClock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { ScheduleBlock } from './scheduleRules';

type Props = {
  onPress(event: ReactMouseEvent): void;
  /** Why it cannot be pressed: the button is disabled and described by the reason. */
  block: ScheduleBlock | null;
  busy?: boolean;
  /** What the page does with the press, or why the last one did not leave it. */
  message?: string | null;
  /** Names the button for screen readers where a page has one for each script. */
  scriptName?: string;
  testId: string;
  /** The page says the reason and the message itself, in the element with this id; the button then draws no text. */
  describedBy?: string;
};

/** **Schedule…** beside a run button: opens the flow editor with the choice of the dialog (#15666). */
export function ScheduleButton({ onPress, block, busy = false, message, scriptName, testId, describedBy }: Props) {
  const { t } = useTranslation('scriptSchedule');
  const ownId = useId();
  const reason = block ? t(/* i18n-dynamic */ `block.${block}`) : null;
  const ownText = !describedBy && Boolean(reason || message);

  return (
    <div className="flex shrink-0 flex-col items-start gap-1 sm:items-end">
      <button
        type="button"
        data-testid={testId}
        disabled={block !== null}
        // Not `disabled`: the focus stays on the button that was pressed.
        aria-disabled={busy || undefined}
        aria-busy={busy || undefined}
        aria-label={scriptName ? t('buttonFor', { script: scriptName }) : undefined}
        aria-describedby={describedBy ?? (ownText ? ownId : undefined)}
        onClick={(event) => {
          if (!busy) onPress(event);
        }}
        className={cn(
          'inline-flex h-10 items-center justify-center gap-2 whitespace-nowrap rounded-md border px-4 text-sm font-medium transition hover:bg-muted',
          'disabled:cursor-not-allowed disabled:opacity-60',
          busy && 'cursor-not-allowed opacity-60',
        )}
      >
        <CalendarClock className="h-4 w-4" aria-hidden="true" />
        {t('button')}
      </button>
      {!describedBy && (
        <div id={ownId} className="max-w-64 text-xs text-muted-foreground sm:text-right">
          {reason && <p>{reason}</p>}
          {/* Always there, so that a text is read out when it appears. */}
          <div role="status">{!reason && message}</div>
        </div>
      )}
    </div>
  );
}
