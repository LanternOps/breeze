import { cn } from '@/lib/utils';

export interface FilterToggleProps {
  /** Visible label; also the checkbox's accessible name. */
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  className?: string;
  /** Test id forwarded to the underlying checkbox for e2e selectors. */
  'data-testid'?: string;
}

/**
 * Shared on/off list filter: a bordered chip holding a checkbox and its label,
 * sized to sit in a filter row beside `FilterSelect`. An applied filter tints
 * the chip, so the row shows at a glance which filters are on (#14031).
 */
export function FilterToggle({ label, checked, onChange, disabled, className, 'data-testid': testId }: FilterToggleProps) {
  return (
    <label
      data-filter-toggle=""
      data-applied={checked ? 'true' : 'false'}
      className={cn(
        'inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md border px-2 text-sm leading-tight transition-colors',
        // Ring for keyboard focus only; a click leaves no ring behind.
        'has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring',
        checked ? 'border-primary/40 bg-primary/10 text-foreground' : 'bg-background text-muted-foreground hover:text-foreground',
        disabled && 'cursor-not-allowed opacity-50',
        className
      )}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        data-testid={testId}
        className="h-3.5 w-3.5 rounded border-border focus:ring-0 focus:ring-offset-0"
      />
      {label}
    </label>
  );
}
