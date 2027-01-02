import type { JSX, ReactNode } from 'react';

export interface PageHeaderProps {
  /** A lucide icon element, rendered in a muted rounded tile beside the title. */
  icon?: ReactNode;
  title: string;
  /** Muted supporting copy under the title, clamped to a readable measure. */
  description?: ReactNode;
  /** Right-aligned action slot (buttons, a window switcher, etc.). Wraps onto
   *  its own line below `md` rather than crowding the title. */
  actions?: ReactNode;
  /** data-testid passthrough on the outer row. */
  testId?: string;
  /** data-testid passthrough on the `h1` title, for pages migrating an
   *  existing heading testid used elsewhere (e.g. e2e specs). */
  headingTestId?: string;
  /** Rendered inside the `h1`, after the title (e.g. `<MaturityBadge feature="…" />`). */
  badge?: ReactNode;
}

/**
 * Shared page-level header row: an optional icon tile, an `h1` title, an
 * optional description, and a right-aligned actions slot. Extracted from the
 * pattern duplicated across AI Agents pages (ImpactPage, RunsListPage) so the
 * title/description/actions layout — and its `md`-breakpoint wrap behavior —
 * lives in one place.
 */
export function PageHeader({
  icon,
  title,
  description,
  actions,
  testId,
  headingTestId,
  badge,
}: PageHeaderProps): JSX.Element {
  return (
    <div
      className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between"
      data-testid={testId}
    >
      <div className="flex min-w-0 items-start gap-3">
        {icon && (
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
            aria-hidden="true"
          >
            {icon}
          </div>
        )}
        <div className="min-w-0 break-words">
          <h1 className="text-xl font-semibold tracking-tight" data-testid={headingTestId}>
            {title}
            {badge && <span className="ml-2 align-middle">{badge}</span>}
          </h1>
          {description && (
            <p className="mt-1 max-w-prose break-words text-muted-foreground">{description}</p>
          )}
        </div>
      </div>

      {actions && (
        <div className="flex flex-wrap items-center gap-2 md:justify-end">{actions}</div>
      )}
    </div>
  );
}

export default PageHeader;
