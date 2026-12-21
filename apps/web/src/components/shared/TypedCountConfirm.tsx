/**
 * At or above this many targets the operator must type the count before a
 * destructive confirm enables, the same gate BulkPurgeDialog uses for bulk
 * permanent delete. Below it a click is enough.
 */
export const TYPED_CONFIRM_THRESHOLD = 10;

export function needsTypedCount(count: number): boolean {
  return count >= TYPED_CONFIRM_THRESHOLD;
}

/** True when no typed count is required, or the typed text is exactly the count. */
export function typedCountMatches(count: number, typed: string): boolean {
  return !needsTypedCount(count) || typed.trim() === String(count);
}

/**
 * Controlled "type the count to confirm" input. The parent owns the typed
 * string (and resets it between openings) and the already translated label.
 */
export function TypedCountConfirm({
  count,
  value,
  onChange,
  label,
  testId,
}: {
  count: number;
  value: string;
  onChange: (value: string) => void;
  label: string;
  testId: string;
}) {
  if (!needsTypedCount(count)) return null;
  return (
    <label className="block">
      <span className="block text-muted-foreground">{label}</span>
      <input
        type="text"
        inputMode="numeric"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        data-testid={testId}
        aria-label={label}
        className="mt-1 w-24 rounded-md border bg-background px-2 py-1 text-sm"
      />
    </label>
  );
}
