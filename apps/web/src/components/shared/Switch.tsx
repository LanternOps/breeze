import { cn } from '@/lib/utils';

/**
 * Toggle switch. On is `primary`, like every selected toggle (DESIGN.md). The
 * knob is 3:1 or more on its track, on and off, in both themes (Switch.test.tsx).
 */
export function Switch({
  checked,
  onToggle,
  testId,
  ariaLabel,
  labelledBy,
  describedBy,
  disabled,
  ariaDisabled,
  title,
  tone = 'primary',
  className,
}: {
  checked: boolean;
  onToggle: () => void;
  testId?: string;
  ariaLabel?: string;
  /** The element that names it, in place of `ariaLabel`. */
  labelledBy?: string;
  describedBy?: string;
  /** Additive (#5216 W01 PR C): a toggle that cannot take effect must not be
   *  clickable — e.g. a tool source tool removed upstream, where flipping it
   *  would be a switch that silently does nothing. Defaults to enabled, so
   *  every pre-existing caller is unchanged. */
  disabled?: boolean;
  /** Off for now: it keeps the focus and says so, and a press does nothing. */
  ariaDisabled?: boolean;
  /** Why it is disabled. */
  title?: string;
  /** `danger`: on turns on something that cannot be taken back, such as a permanent removal. */
  tone?: 'primary' | 'danger';
  className?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      {...(ariaLabel && !labelledBy ? { 'aria-label': ariaLabel } : {})}
      onClick={ariaDisabled ? undefined : onToggle}
      disabled={disabled}
      aria-disabled={ariaDisabled || undefined}
      title={title}
      {...(testId ? { 'data-testid': testId } : {})}
      className={cn(
        'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition',
        'focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        !checked ? 'bg-muted' : tone === 'danger' ? 'bg-destructive' : 'bg-primary',
        (disabled || ariaDisabled) && 'cursor-not-allowed opacity-50',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'inline-block h-5 w-5 rounded-full transition',
          !checked ? 'translate-x-1 bg-muted-foreground' : tone === 'danger' ? 'translate-x-5 bg-destructive-foreground' : 'translate-x-5 bg-primary-foreground',
        )}
      />
    </button>
  );
}
