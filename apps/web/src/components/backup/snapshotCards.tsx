import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import '../../lib/i18n';

/** How many snapshot cards a wizard draws at once; a device can hold hundreds of restore points. */
const CARDS = 12;

type Titled = { id: string; label?: string | null; createdAt?: string | null };

/** One way to write the time of a snapshot or of a reading on the backup pages. */
export const SNAPSHOT_TIME = { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' } as const;

/** A snapshot without a label goes by the time it was taken. */
export function snapshotTitle(snapshot: Titled): string {
  return snapshot.label || (snapshot.createdAt ? formatDateTime(snapshot.createdAt, SNAPSHOT_TIME) : snapshot.id);
}

/**
 * The first cards of a list, and more on request. The selected one is always
 * among them. A change of `listKey` (another device) starts again at the top.
 */
export function useShownSnapshots<T extends { id: string }>(list: readonly T[], selectedId: string, listKey: string) {
  const [asked, setAsked] = useState({ listKey, cards: CARDS });
  const cards = asked.listKey === listKey ? asked.cards : CARDS;
  const selected = list.findIndex((snapshot) => snapshot.id === selectedId);
  const count = Math.max(cards, Math.ceil((selected + 1) / CARDS) * CARDS);
  return {
    shown: list.slice(0, count),
    total: list.length,
    showMore: () => setAsked({ listKey, cards: count + CARDS }),
  };
}

export function ShowMoreSnapshots({ shown, total, onMore }: { shown: number; total: number; onMore: () => void }) {
  const { t } = useTranslation('backup');
  if (shown >= total) return null;
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
      <span>{t('snapshotCards.shown', { shown, total })}</span>
      <button
        type="button"
        data-testid="snapshots-show-more"
        onClick={onMore}
        className="rounded-md border px-3 py-1.5 text-sm font-medium text-foreground hover:bg-accent"
      >
        {t('snapshotCards.showMore')}
      </button>
    </div>
  );
}
