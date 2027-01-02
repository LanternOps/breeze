import type { JSX, MouseEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import type { PermissionAction, PermissionResource } from '@breeze/shared';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { formatNumber } from '@/lib/i18n/format';

export interface SubCount {
  /** Becomes the `record-jump-off-<entry id>-<id>` test id. */
  id: string;
  label: string;
  href: string | null;
  count?: number;
  zeroLabel?: string;
}

export interface JumpOff {
  /** Stable id; becomes the `record-jump-off-<id>` test id. */
  id: string;
  label: string;
  /** From a link producer (`lib/siteLinks.ts`); an entry with no href is not drawn. */
  href: string | null;
  icon?: ReactNode;
  /** An entry without this grant is absent, not disabled. */
  permission?: { resource: PermissionResource; action: PermissionAction };
  /** Drawn only when given. Must equal the row total the link opens. */
  count?: number;
  /** Said in words in place of a zero count, which would read as a large "0". */
  zeroLabel?: string;
  /**
   * A breakdown of `count`, drawn as a row of links under the tile (siblings of
   * the tile's anchor, never nested in it). One with no href or no numeric
   * count is not drawn; none are drawn while `countFailed` (the entry's Could
   * not load and Retry stand for them).
   */
  subCounts?: SubCount[];
  /** The count's read failed: say so, keep the link, offer Retry. */
  countFailed?: boolean;
  onRetry?: () => void;
  /**
   * Called from the anchor's own click, before anything else. A handler that
   * takes over navigation (an organization switch) prevents default and should
   * leave modified and middle clicks alone. A plain click it leaves alone, on a
   * link to another tab of this same record, moves the hash (`claimSamePageHashClick`).
   */
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
}

const TILE_CLASS =
  'block rounded-lg border bg-card p-4 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring';

function followEntry(event: MouseEvent<HTMLAnchorElement>, entry: JumpOff): void {
  entry.onClick?.(event);
  claimSamePageHashClick(event);
}

/**
 * The jump-off strip of a record's Overview (spec §4.3): one tile per
 * destination, in the organization overview's stat-tile style. Shared by the
 * site Overview and (W10) the organization Overview.
 */
export default function RecordJumpOffs({
  entries,
  couldNotLoadLabel,
}: {
  entries: JumpOff[];
  couldNotLoadLabel: string;
}): JSX.Element {
  const { t } = useTranslation('common');
  const { can } = usePermissions();
  const visible = entries.filter((e) => e.href && (!e.permission || can(e.permission.resource, e.permission.action)));

  return (
    <div data-testid="record-jump-offs" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {visible.map((entry) => (
        <div key={entry.id} className="flex flex-col gap-1">
          <a href={entry.href ?? undefined} data-testid={`record-jump-off-${entry.id}`} className={TILE_CLASS} onClick={(event) => followEntry(event, entry)}>
            <span className="flex items-center gap-2 text-sm font-medium">
              {entry.icon}
              {entry.label}
            </span>
            {!entry.countFailed && typeof entry.count === 'number' && (
              <span data-testid={`record-jump-off-${entry.id}-count`} className={entry.count === 0 && entry.zeroLabel ? 'mt-2 block text-sm text-muted-foreground' : 'mt-2 block text-2xl font-semibold'}>
                {entry.count === 0 && entry.zeroLabel ? entry.zeroLabel : formatNumber(entry.count)}
              </span>
            )}
          </a>
          {!entry.countFailed && entry.subCounts && (
            <div className="flex flex-wrap gap-x-3 gap-y-1 px-1 text-xs text-muted-foreground">
              {entry.subCounts
                .filter((sub): sub is SubCount & { href: string; count: number } => !!sub.href && typeof sub.count === 'number')
                .map((sub) => (
                  <a
                    key={sub.id}
                    href={sub.href}
                    onClick={(event) => claimSamePageHashClick(event)}
                    data-testid={`record-jump-off-${entry.id}-${sub.id}`}
                    className="underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {sub.count === 0 && sub.zeroLabel ? sub.zeroLabel : `${formatNumber(sub.count)} ${sub.label}`}
                  </a>
                ))}
            </div>
          )}
          {entry.countFailed && (
            <p className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
              <span>{couldNotLoadLabel}</span>
              {entry.onRetry && (
                <button
                  type="button"
                  data-testid={`record-jump-off-${entry.id}-retry`}
                  onClick={entry.onRetry}
                  className="underline hover:text-foreground"
                >
                  {t('actions.retry')}
                </button>
              )}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}
