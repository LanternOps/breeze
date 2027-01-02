import { useEffect, useId, useRef, type ReactNode } from 'react';
import StatusIcon from './StatusIcon';

type ResultCardProps = {
  variant: 'success' | 'error';
  title: string;
  description: string;
  testId?: string;
  /** Where to go from here. */
  children?: ReactNode;
};

/**
 * What came of a form, in the place of the form. The button that was pressed is
 * gone, and the focus with it: the heading takes it, so that the result is read
 * and the next Tab goes to the way on.
 */
export default function ResultCard({ variant, title, description, testId, children }: ResultCardProps) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const descriptionId = useId();
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <div data-testid={testId} className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
      <div className="space-y-2 text-center">
        <StatusIcon variant={variant} />
        <h2 ref={headingRef} tabIndex={-1} aria-describedby={descriptionId} className="text-lg font-semibold focus:outline-hidden">
          {title}
        </h2>
        <p id={descriptionId} className="text-sm text-muted-foreground">{description}</p>
      </div>
      {children}
    </div>
  );
}
