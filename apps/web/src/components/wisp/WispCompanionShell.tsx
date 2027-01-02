import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CurrentActivity } from '@breeze/shared';
import { useAiStore, type WispState } from '@/stores/aiStore';
import { wispPaneHandedOff } from '@/stores/aiPageContext';
import { useDockStore } from '@/stores/dockStore';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import WispRailStrip from './WispRailStrip';

/** Tailwind's `lg`: the rail sits beside the thread from here up, and collapses to the strip below. */
export const WISP_RAIL_WIDE_QUERY = '(min-width: 1024px)';

/**
 * The companion layout shared by the Wisp home and the thread page (W01
 * #10211, spec §4.1): the conversation column at reading width filling the
 * height under the shell header, and the rail at the right from `lg` up.
 * Below `lg` the rail collapses to a status strip whose Details button opens
 * it in a drawer.
 *
 * Exactly one rail is mounted at a time (aside or drawer, by media query):
 * mounting both would fetch every rail panel twice and put the `#needs-you`,
 * `#links` and `#activity` ids on the page twice.
 *
 * While the right dock is open, with Breeze AI, Help or Ticket reply, the rail
 * collapses to the strip at every width: a third column would crush the
 * conversation, and the AI pane already carries the grant, spend and pause
 * controls. The content keeps clear of the fixed dock only while it is open. A pane handed off to
 * the page's composer (AiChatSidebar) counts as closed: it carries none of
 * those controls, so the rail keeps them.
 *
 * Height: `data-wisp-shell` turns the dashboard `<main>` into a flex column
 * (globals.css), so `flex-1` takes exactly the space left under the accent
 * strip and any banner (MFA, trust) instead of a fixed height they would push
 * below the fold. The negative bottom margin gives back main's bottom padding
 * so the composer sits near the bottom edge.
 */
export default function WispCompanionShell({
  testId,
  wisp,
  current,
  currentUnread = false,
  needsYouCount,
  banners,
  column,
  rail,
}: {
  testId: string;
  wisp: NonNullable<WispState>;
  current: CurrentActivity;
  /** The live activity could not be read: `current` null does not mean idle. */
  currentUnread?: boolean;
  needsYouCount: number;
  /** Stale and partner-disabled notices, above the column. */
  banners?: ReactNode;
  column: ReactNode;
  rail: ReactNode;
}) {
  const { t } = useTranslation('ai');
  const wide = useMediaQuery(WISP_RAIL_WIDE_QUERY);
  // The dock is fixed over the right 400 px on lg+: keep the content clear of it (as /ai/chat does).
  // An AI pane handed off to this page's composer counts as closed: the rail keeps the grant controls.
  const shown = useDockStore((s) => s.shown);
  const aiHandedOff = useAiStore(wispPaneHandedOff);
  const dockOpen = shown !== null && !(shown === 'ai' && aiHandedOff);
  const showAside = wide && !dockOpen;

  return (
    <div
      data-testid={testId}
      data-wisp-shell=""
      className={`-mb-4 flex min-h-[28rem] w-full flex-1 gap-6 md:-mb-6${dockOpen ? ' lg:pr-[400px]' : ''}`}
    >
      <div className="mx-auto flex min-w-0 max-w-[60rem] flex-1 flex-col gap-3">
        {banners}
        {!showAside && (
          <WispRailStrip wisp={wisp} current={current} currentUnread={currentUnread} needsYouCount={needsYouCount} rail={rail} visibleWhenWide={wide} />
        )}
        {column}
      </div>
      {showAside && (
        <aside
          aria-label={t('wisp.title')}
          data-testid="wisp-rail-aside"
          className="w-80 shrink-0 overflow-y-auto pb-4 xl:w-[22rem]"
        >
          {rail}
        </aside>
      )}
    </div>
  );
}
