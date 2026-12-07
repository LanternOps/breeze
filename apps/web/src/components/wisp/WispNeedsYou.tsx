import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BellRing } from 'lucide-react';
import type { Concern, WispNeedsYouCount } from '@breeze/shared';
import { WispConcernsPanel } from '../ai/WispConcernsPanel';
import { parseReviewHash } from './wispThreadHash';

const live = (c: Pick<Concern, 'status'>) => c.status === 'open' || c.status === 'snoozed';

/**
 * "Needs your attention" on the Wisp home (W08 Task 9): the grant's live
 * concerns, approvals first. The rows, snooze/dismiss/feedback and the
 * `#concern=<id>` deep link are W05/W06's `WispConcernsPanel` — reused, not
 * re-implemented — listed grant-wide like the thread page. Approvals open in
 * the existing approval surface from each row; nothing here decides one.
 *
 * #12946: the number is the server's count (GET /wisp/concerns and the home
 * payload carry the same one), never the length of the capped list: rollup
 * children count once as their parent and readiness notes not at all.
 */
export default function WispNeedsYou({
  grantId,
  threadId,
  initial,
  initialCount = null,
  onCountChange,
  refreshKey = 0,
}: {
  grantId: string;
  threadId: string;
  initial: Concern[];
  /** The server's count to show before the list loads (the home payload, or the thread page's own read); null until one is known or when it was unreadable. */
  initialCount?: number | null;
  /** Each count a reload brings, so the host's strip shows the same number (#12979). */
  onCountChange?: (total: number) => void;
  /** Bumped by the host to reload the concerns (the rail's activity key). */
  refreshKey?: number;
}) {
  const { t } = useTranslation('ai');
  const [concerns, setConcerns] = useState<Concern[]>(initial);
  const [count, setCount] = useState<number | null>(initialCount);
  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;
  // A load without a readable count keeps the last one: no number is made up from the rows.
  const onLoaded = (next: Concern[], needsYouCount: WispNeedsYouCount | null) => {
    setConcerns(next);
    if (needsYouCount === null) return;
    setCount(needsYouCount.total);
    onCountChangeRef.current?.(needsYouCount.total);
  };
  // #12956: a digest's Open lands here as `#review=<ids>`; the panel lists
  // those concerns first. Read after mount (the fragment never reaches the
  // server, #2421) and on every hash change; any other hash ends the review.
  const [reviewConcernIds, setReviewConcernIds] = useState<string[] | null>(null);
  useEffect(() => {
    const onHash = () => setReviewConcernIds(parseReviewHash(window.location.hash));
    onHash();
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const approvals = concerns.filter((c) => live(c) && c.approvalIntentId != null).length;

  return (
    <section id="needs-you" className="overflow-hidden rounded-lg border bg-card" data-testid="wisp-needs-you" aria-labelledby="wisp-needs-you-title">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
        <h2 id="wisp-needs-you-title" className="flex items-center gap-1.5 text-sm font-semibold">
          <BellRing className="h-4 w-4" aria-hidden="true" />
          {t('wisp.home.needsYouTitle')}
        </h2>
        <div className="flex items-center gap-2 text-[11px]">
          {count !== null && count > 0 && (
            <span className="text-muted-foreground" data-testid="wisp-needs-you-count">
              {t('wisp.home.needsYouCount', { count })}
            </span>
          )}
          {approvals > 0 && (
            <span className="rounded-full bg-amber-500/15 px-2 py-0.5 font-medium text-amber-700 dark:text-amber-300" data-testid="wisp-needs-you-approvals">
              {t('wisp.home.needsYouApprovals', { count: approvals })}
            </span>
          )}
        </div>
      </div>
      <WispConcernsPanel key={grantId} grantId={grantId} threadId={threadId} crossOrg title="" onLoaded={onLoaded} refreshKey={refreshKey} reviewConcernIds={reviewConcernIds} />
    </section>
  );
}
