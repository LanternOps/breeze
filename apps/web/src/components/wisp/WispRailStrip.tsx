import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Sparkles } from 'lucide-react';
import type { CurrentActivity } from '@breeze/shared';
import { Drawer } from '@/components/shared/Drawer';
import { useAiStore, type WispState } from '@/stores/aiStore';

/** Same dots as the identity card's state line. */
const STATUS_DOT: Record<string, string> = {
  active: 'bg-success',
  paused: 'bg-warning-strong',
};

/**
 * Hashes that point into the rail: a nudge's `#concern=<id>`, a digest's
 * `#review=<ids>` (#12956) and the section links. Below `lg` the rail exists
 * only inside the drawer, so the drawer opens for them or the link would land
 * on nothing.
 */
const RAIL_HASH = /^#(concern=|review=|needs-you$|links$|activity$)/;
const railHash = () => typeof window !== 'undefined' && RAIL_HASH.test(window.location.hash);

/**
 * The rail below `lg` (W01 #10211, spec §4.1): one row under the shell header
 * with the state line (or the live "Checking …" line), how many items need
 * the user, and Details, which opens the whole rail in the shared Drawer.
 * The drawer is `w-full max-w-md`, so a phone gets it edge to edge.
 */
export default function WispRailStrip({
  wisp,
  current,
  currentUnread = false,
  needsYouCount,
  rail,
  visibleWhenWide = false,
}: {
  wisp: NonNullable<WispState>;
  current: CurrentActivity;
  /** The live activity could not be read: `current` null does not mean idle. */
  currentUnread?: boolean;
  needsYouCount: number;
  rail: ReactNode;
  /**
   * Also shown from `lg` up: the shell collapses the rail to the strip there
   * while the docked AI pane is open. Off, `lg:hidden` keeps the strip out of
   * a wide layout before the media query has answered. On, a rail hash
   * already in the URL at mount does not open the drawer (the aside showed it).
   */
  visibleWhenWide?: boolean;
}) {
  const { t } = useTranslation('ai');
  // Closed on the first render (the server never sees the hash, #2421); the
  // effect adopts a rail hash on mount and on every later hash change.
  const [open, setOpen] = useState(false);
  // Mounted at a wide width (the docked pane just opened), the aside already
  // showed the rail for the hash: only a later hash change opens the drawer.
  const adoptHashOnMount = useRef(!visibleWhenWide);
  // The drawer covers the composer (edge to edge on a phone), and the cards
  // that ask for the composer live inside it (a concern's Discuss). A request
  // for either composer closes it. Adjusted during render, not in an effect,
  // so the close commits together with the composer's own focus: the drawer
  // hands focus back to Details in its cleanup, cleanups run before effects,
  // and the composer keeps the focus it was asked to take.
  const composerRequests = useAiStore((s) => s.composerFocusRequest + s.wispPageComposerFocusRequest);
  const [seenComposerRequests, setSeenComposerRequests] = useState(composerRequests);
  if (!Object.is(composerRequests, seenComposerRequests)) {
    setSeenComposerRequests(composerRequests);
    if (open) setOpen(false);
  }

  useEffect(() => {
    const onHash = () => { if (railHash()) setOpen(true); };
    if (adoptHashOnMount.current) onHash();
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  return (
    <div className={visibleWhenWide ? undefined : 'lg:hidden'} data-testid="wisp-rail-strip">
      <div className="flex items-center gap-2 rounded-lg border bg-card py-1.5 pl-3 pr-1.5">
        <Sparkles className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <span className="shrink-0 text-sm font-semibold">{t('wisp.title')}</span>
        <p
          data-testid="wisp-rail-strip-state"
          aria-live="polite"
          className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-muted-foreground"
        >
          {current ? (
            <>
              <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-primary" aria-hidden="true" />
              <span className="truncate">
                {current.orgName ? t('wisp.live.checking', { org: current.orgName }) : t('wisp.live.checkingUnnamed')}
              </span>
            </>
          ) : (
            <>
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${(currentUnread ? undefined : STATUS_DOT[wisp.status]) ?? 'bg-chart-neutral'}`}
                aria-hidden="true"
              />
              {/* One short line: the unread note stands alone here, beside the status in the card. */}
              <span className={currentUnread ? undefined : 'truncate'}>
                {currentUnread ? t('wisp.live.unread') : t(/* i18n-dynamic */ `wisp.header.status.${wisp.status}`)}
              </span>
            </>
          )}
        </p>
        {needsYouCount > 0 && (
          <span
            data-testid="wisp-rail-strip-needs-you"
            className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary-ink"
          >
            {t('wisp.home.needsYouCount', { count: needsYouCount })}
          </span>
        )}
        <button
          type="button"
          data-testid="wisp-rail-details"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(true)}
          className="min-h-10 shrink-0 rounded-md border px-3 text-xs font-medium hover:bg-muted"
        >
          {t('wisp.rail.details')}
        </button>
      </div>
      <Drawer open={open} onClose={() => setOpen(false)} title={t('wisp.title')} width="max-w-md" dataTestId="wisp-rail-drawer">
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{rail}</div>
      </Drawer>
    </div>
  );
}
