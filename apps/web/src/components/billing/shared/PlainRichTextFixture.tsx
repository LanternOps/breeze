/** Stands in for the rich text editor, which jsdom cannot type into. */
export function PlainRichText({ value, onChange, ariaLabel, testId }: { value: string; onChange: (html: string) => void; ariaLabel?: string; testId?: string }) {
  return <textarea aria-label={ariaLabel} data-testid={testId} value={value} onChange={(e) => onChange(e.target.value)} />;
}
