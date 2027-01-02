import { useEffect, useRef, type JSX, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { AiRecordKind } from '@breeze/shared';
import { useRecordPageContext } from '@/hooks/useRecordPageContext';
import { usePermissions } from '@/lib/permissions';
import { usePageItemName } from '../../layout/usePageItemName';
import type { EntityKind } from '../EntityLink';
import { StateRegion, useStateRegion } from '../states/StateRegion';
import { RecordHeader } from './RecordHeader';
import { RecordState } from './RecordState';
import { RecordTabPanels, RecordTabStrip } from './RecordTabs';
import { permittedTabs, recordTabInHash, useActiveRecordTab, useRecordHash } from './recordTabHash';
import type { RecordContext, RecordPageBase, RecordPageContent, RecordPageProps, RecordSource } from './types';
import { useRecordSource } from './useRecordSource';

/** The kinds the assistant can be anchored to. Another kind gets the tab title only. */
const AI_KINDS: Partial<Record<EntityKind, AiRecordKind>> = { org: 'organization', site: 'site', ticket: 'ticket' };

/**
 * One layout for every record: the read and its states, the header, the tabs in
 * the hash and the selected panel. The page describes its record; it draws none
 * of these itself. With `record` and `status` in place of `load` the page owns
 * the data, and with `activeTab` also the selected tab. With `body` in place of
 * `tabs` it keeps its own body under the shell's header and states.
 */
export function RecordPage<T>(props: RecordPageProps<T>): JSX.Element {
  return 'load' in props ? <LoadedRecordPage {...props} /> : <RecordView {...props} />;
}

function LoadedRecordPage<T>({
  load,
  ...page
}: RecordPageBase<T> & RecordPageContent<T> & { load(id: string, signal: AbortSignal): Promise<T> }): JSX.Element {
  const source = useRecordSource(page.id, load);
  return <RecordView {...page} {...source} />;
}

function RecordView<T>({
  kind,
  id,
  object,
  home,
  header,
  tabs,
  body,
  breadcrumbs,
  notFoundDetail,
  context,
  resolveTab,
  tabIdPrefix,
  tabStripTestId,
  clearSelectionOnReselect = false,
  copy,
  className,
  contentClassName = 'space-y-6',
  headerClassName,
  pinned = false,
  testId,
  record,
  status,
  refreshFailed = false,
  reload,
  setRecord,
  activeTab: pageTab,
  onTabChange,
}: RecordPageBase<T> & RecordPageContent<T> & RecordSource<T> & { activeTab?: string; onTabChange?(id: string): void }): JSX.Element {
  const { permissions, can } = usePermissions();
  const loaded = status === 'ready' ? record : null;

  const place = useRecordHash();
  // Without a strip there is no tab for the shell to keep in the hash.
  const pageOwnsTab = body !== undefined || pageTab !== undefined || onTabChange !== undefined;
  const openTab = (tab: string) => {
    if (!pageOwnsTab) place.openTab(tab, clearSelectionOnReselect ? keysOfOpenTab : ownKeys, { clearSelection: clearSelectionOnReselect });
    else if (onTabChange) onTabChange(tab);
    else console.error(`[record] ${testId}: ctx.openTab was called, and the page that owns the selection passed no onTabChange`);
  };

  const ctx: RecordContext<T> = {
    can,
    openTab,
    setRecord: (next) => {
      if (setRecord) setRecord(next);
      else console.error(`[record] ${testId}: ctx.setRecord was called, and the page that owns the record passed no setRecord`);
    },
    reload: async (opts) => {
      if (reload) await reload(opts);
      else console.error(`[record] ${testId}: ctx.reload was called, and the page that owns the record passed no reload`);
    },
  };

  const allTabs = loaded === null || !tabs ? [] : tabs(loaded, ctx);
  const allIds = allTabs.map((tab) => tab.id);
  const visible = permittedTabs(allTabs, permissions);
  const hashTab = useActiveRecordTab(place, {
    enabled: loaded !== null && !pageOwnsTab,
    settled: permissions !== undefined,
    visibleIds: visible.map((tab) => tab.id),
    allIds,
    resolveTab,
    ownKeys,
  });
  const activeTab = body ? pageTab : !pageOwnsTab ? hashTab : visible.some((tab) => tab.id === pageTab) ? pageTab : visible[0]?.id;

  /** The keys that leave a hash together with the tab it has open, when `next` opens. */
  function ownKeys(hash: string, next: string): readonly string[] {
    return openIn(hash) === next ? [] : keysOfOpenTab(hash);
  }
  function openIn(hash: string): string | undefined {
    return recordTabInHash(hash, allIds) ?? hashTab;
  }
  function keysOfOpenTab(hash: string): readonly string[] {
    const open = openIn(hash);
    return allTabs.find((tab) => tab.id === open)?.hashKeys ?? [];
  }

  const spec = loaded === null ? null : header(loaded, { ...ctx, activeTab });
  const anchor = loaded === null ? null : (context?.(loaded) ?? null);
  const aiKind = AI_KINDS[kind];
  usePageItemName(anchor?.label ?? spec?.title);
  useRecordPageContext(anchor && aiKind ? { kind: aiKind, id, ...anchor } : null);

  const strip = { tabs: visible, activeTab, onTabChange: openTab, testIdPrefix: tabIdPrefix ?? `${testId}-tab-` };

  return (
    // Keeps focus over Retry; its first heading is the record's title.
    <StateRegion label={spec?.title ?? object} className={className}>
      {loaded === null || spec === null ? (
        <RecordState {...{ id, object, home, copy, notFoundDetail, status, testId }} framed onRetry={reload && (() => void reload())} />
      ) : (
        // Keyed: an open confirmation or a panel's draft never passes to the next record.
        <div key={id} className={contentClassName}>
          <Top pinned={pinned} activeTab={activeTab} testId={testId}>
            <RecordHeader
              kind={kind}
              id={id}
              record={loaded}
              spec={spec}
              breadcrumbs={breadcrumbs(loaded)}
              can={can}
              className={pinned ? `gap-2! [&>header]:gap-y-1.5 ${headerClassName ?? ''}` : headerClassName}
              framed={!pinned}
              testId={testId}
            />
            {/* Mounted before it has words, so that they are announced. */}
            <div role="status" className={refreshFailed ? undefined : 'sr-only'}>
              {refreshFailed && <RefreshNotice testId={testId} onRetry={reload && (() => void reload({ silent: true }))} />}
            </div>
            {!body && <RecordTabStrip {...strip} stripTestId={tabStripTestId} />}
          </Top>
          {body ? body(loaded, ctx) : <RecordTabPanels {...strip} record={loaded} ctx={ctx} />}
        </div>
      )}
    </StateRegion>
  );
}

/** Under a pinned block: room for the focus ring, and for a line that grows while it has the focus. */
const FOCUS_ROOM = 8;

/**
 * What stands above the content: nothing around it, or one block that stays in view.
 * The negative margins bleed over the padding of `<main>` (p-4, md:p-6), so that the
 * content passes behind the block and not beside it. The negative `top` does the same
 * above: a sticky offset counts from inside that padding. `-mt-4` is the distance a
 * notice of the frame keeps below it (`mb-4`): more would lie over that notice.
 * On a phone and in a low window (below 700 px) it would take up to half of the window,
 * so there it scrolls away with the page.
 */
function Top({ pinned, activeTab, testId, children }: { pinned: boolean; activeTab: string | undefined; testId: string; children: ReactNode }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const shown = useRef(activeTab);
  useEffect(() => {
    if (shown.current === activeTab) return;
    shown.current = activeTab;
    // Without this the place in a long tab carries over into the next one.
    if (pinned) (ref.current?.closest('main') ?? window).scrollTo?.({ top: 0 });
  }, [pinned, activeTab]);
  // The browser brings a focused element into view, and under this block is not view:
  // the scroller leaves out as much as the block covers. Measured, because the block
  // wraps to two and three times its height on a narrow screen and with a hint. Where
  // the block scrolls away it covers nothing. Its size changes with the window's width,
  // and not with its height: that the window alone tells.
  useEffect(() => {
    const block = ref.current;
    const scroller = block?.closest('main');
    if (!pinned || !block || !scroller) return;
    const measure = () => {
      const stays = getComputedStyle(block).position === 'sticky';
      scroller.style.scrollPaddingTop = stays ? `${block.offsetHeight + FOCUS_ROOM}px` : '';
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(block, { box: 'border-box' });
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      scroller.style.scrollPaddingTop = '';
    };
  }, [pinned]);
  if (!pinned) return <>{children}</>;
  return (
    <div
      ref={ref}
      data-testid={`${testId}-pinned`}
      className="sticky -top-4 z-20 -mx-4 -mt-4 space-y-2 bg-background px-4 pt-4 max-sm:static [@media(max-height:699px)]:static md:-top-6 md:-mx-6 md:px-6"
    >
      {children}
    </div>
  );
}

/** Inside the page's `StateRegion`: the notice goes when Retry succeeds, and focus goes to the record's title. */
function RefreshNotice({ testId, onRetry }: { testId: string; onRetry?: () => void }): JSX.Element {
  const { t } = useTranslation('common');
  const region = useStateRegion();
  return (
    <div
      data-testid={`${testId}-refresh-failed`}
      className="flex flex-wrap items-center gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm"
    >
      <span>{t('recordPage.refreshFailed')}</span>
      {onRetry && (
        <button
          type="button"
          className="font-medium underline underline-offset-2"
          data-testid={`${testId}-refresh-retry`}
          onClick={(event) => {
            region?.retryStarted(event.currentTarget);
            onRetry();
          }}
        >
          {t('stateParts.error.retry')}
        </button>
      )}
    </div>
  );
}
