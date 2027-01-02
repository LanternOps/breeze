import { cn } from '@/lib/utils';

/** Toggle switch matching the app-wide pattern (PatchTab, backup primitives). */
export function Switch({
  checked,
  onToggle,
  testId,
  ariaLabel,
  disabled,
  ariaDisabled,
  title,
}: {
  checked: boolean;
  onToggle: () => void;
  testId?: string;
  ariaLabel?: string;
  /** Additive (#5216 W01 PR C): a toggle that cannot take effect must not be
   *  clickable — e.g. a tool source tool removed upstream, where flipping it
   *  would be a switch that silently does nothing. Defaults to enabled, so
   *  every pre-existing caller is unchanged. */
  disabled?: boolean;
  /** Off for now: it keeps the focus and says so, and a press does nothing. */
  ariaDisabled?: boolean;
  /** Why it is disabled. */
  title?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      {...(ariaLabel ? { 'aria-label': ariaLabel } : {})}
      onClick={ariaDisabled ? undefined : onToggle}
      disabled={disabled}
      aria-disabled={ariaDisabled || undefined}
      title={title}
      {...(testId ? { 'data-testid': testId } : {})}
      className={cn(
        'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition',
        checked ? 'bg-emerald-500/80' : 'bg-muted',
        (disabled || ariaDisabled) && 'cursor-not-allowed opacity-50',
      )}
    >
      <span
        className={cn(
          'inline-block h-5 w-5 rounded-full bg-white transition',
          checked ? 'translate-x-5' : 'translate-x-1',
        )}
      />
    </button>
  );
}
