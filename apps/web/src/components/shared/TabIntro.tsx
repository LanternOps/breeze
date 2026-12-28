import type { JSX, ReactNode } from 'react';

/**
 * The first row of a page that is one tab of an area: what the tab holds, with
 * its actions on the right. It has no heading: the area's title stands above the
 * tabs, and the open tab names the page.
 */
export function TabIntro({ children, actions, testId }: { children: ReactNode; actions?: ReactNode; testId?: string }): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3" data-testid={testId}>
      <p className="max-w-prose text-pretty text-sm text-muted-foreground">{children}</p>
      {actions && <div className="flex flex-wrap items-center gap-3">{actions}</div>}
    </div>
  );
}
