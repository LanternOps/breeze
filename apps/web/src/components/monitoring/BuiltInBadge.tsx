/**
 * Marks a monitor provisioned by Breeze (monitor_definitions.builtin_key).
 * Purely informational: built-ins are ordinary partner-owned rows.
 */
export function BuiltInBadge({ label, hint }: { label: string; hint?: string }) {
  return (
    <span
      data-testid="monitor-built-in-badge"
      title={hint}
      className="inline-flex items-center rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground/70 dark:text-muted-foreground"
    >
      {label}
    </span>
  );
}
