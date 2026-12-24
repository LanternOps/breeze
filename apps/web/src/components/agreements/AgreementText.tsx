import type { JSX } from 'react';

/**
 * The text of an agreement as it was stored. The server sanitizes a body when
 * it is saved, and this is the one place of the template editor that puts it
 * into the page: the preview and an older version both go through here.
 */
export default function AgreementText({ html, testId }: { html: string; testId: string }): JSX.Element {
  return (
    <div
      className="prose prose-sm dark:prose-invert max-w-none rounded-md border bg-background p-3"
      data-testid={testId}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
