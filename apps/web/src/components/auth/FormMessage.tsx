import type { ReactNode } from 'react';

type MessageProps = {
  id?: string;
  testId?: string;
  children?: ReactNode;
};

/**
 * Why the form was refused. The region stays in the page without a text: one
 * that arrives together with its text is not read out everywhere.
 */
export function FormError({ id, testId, children }: MessageProps) {
  return (
    <div id={id} role="alert" className="empty:sr-only">
      {children ? (
        <div
          data-testid={testId}
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** What is wrong with one field, under it. The field names `id` in `aria-describedby`. */
export function FieldError({ id, testId, children }: MessageProps & { id: string }) {
  return (
    <div id={id} role="alert" className="text-sm text-destructive not-empty:mt-2">
      {children ? <p data-testid={testId}>{children}</p> : null}
    </div>
  );
}

/** What a field with a `FieldError` says about itself. `help` is the id of a text that is always there. */
export function fieldState(errorId: string, invalid: unknown, help?: string) {
  return {
    'aria-invalid': invalid ? true : undefined,
    'aria-describedby': [help, invalid ? errorId : undefined].filter(Boolean).join(' ') || undefined,
  } as const;
}
