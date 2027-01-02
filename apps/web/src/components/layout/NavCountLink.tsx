import { cn } from '@/lib/utils';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { encodeAlertsHash } from '../alerts/alertsLink';
import { hashFor } from '../tickets/ticketsPageHash';

/** What the number on Alerts counts (`GET /nav/counts`): the active alerts. */
export const COUNTED_ALERTS_HREF = `/alerts${encodeAlertsHash({ status: ['active'] })}`;
/** What the number on Tickets counts: the open tickets assigned to the signed-in person. */
export const COUNTED_TICKETS_HREF = `/tickets${hashFor({ selection: null, queue: 'mine' })}`;

/**
 * The number at the end of a menu row, as a link of its own to what it counts.
 * It lies over the row's link, beside it in the document like the pin, in a row
 * that is `relative flex` and leaves 44px free for it.
 */
export default function NavCountLink({ href, label, shown, filled, onSamePage }: {
  href: string;
  /** What the number counts, in words; also the tooltip. */
  label: string;
  /** The number as it is written, "99+" above ninety-nine. */
  shown: string;
  /** The row is the open page, in the primary color. */
  filled: boolean;
  /** The list is on the open page, which changes without being loaded again. */
  onSamePage?: () => void;
}) {
  return (
    <a
      href={href}
      onClick={(event) => { if (claimSamePageHashClick(event, href)) onSamePage?.(); }}
      aria-label={label}
      title={label}
      data-testid="nav-count-link"
      className={cn(
        'absolute right-1.5 top-1/2 flex h-7 min-w-8 -translate-y-1/2 items-center justify-center rounded-md px-1 text-xs font-medium tabular-nums transition-colors',
        // Inside its box: the menu clips an outline drawn outside it.
        'focus-visible:-outline-offset-2',
        filled
          ? 'text-primary-foreground hover:bg-primary-foreground/20 focus-visible:outline-primary-foreground'
          : 'text-muted-foreground hover:bg-muted hover:text-foreground',
      )}
    >
      {shown}
    </a>
  );
}
