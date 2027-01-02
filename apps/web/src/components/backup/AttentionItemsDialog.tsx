import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ListPageSize } from '@breeze/shared';
import { ListFetchError } from '../../lib/fetchAllPages';
import { formatNumber } from '../../lib/i18n/format';
import { Dialog } from '../shared/Dialog';
import { ListPager } from '../shared/list';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { AttentionEntry } from './AttentionEntry';
import { fetchAttentionPage, type AttentionPage } from './attentionItems';
import '../../lib/i18n';

const PAGE_SIZES: readonly ListPageSize[] = [25, 50, 100];

/** Everything of the organization that needs attention, page by page. Mount it only while it is open, and anew for another organization. */
export function AttentionItemsDialog({ orgId, onClose }: { orgId: string | undefined; onClose: () => void }) {
  const { t } = useTranslation('backup');
  const [view, setView] = useState<{ page: number; size: ListPageSize }>({ page: 1, size: 25 });
  const [answer, setAnswer] = useState<AttentionPage | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  // What `answer` and `state` are about: another page is loading until its read begins.
  const [readView, setReadView] = useState(view);
  const latest = useRef(0);

  const read = useCallback(async () => {
    const mine = ++latest.current;
    setState('loading');
    setReadView(view);
    try {
      const body = await fetchAttentionPage(view.page, view.size, orgId);
      if (mine !== latest.current) return;
      setAnswer(body);
      setState('ready');
    } catch (err) {
      if (mine !== latest.current) return;
      if (err instanceof ListFetchError && err.status === 401) return; // the auth redirect handles it
      console.error('[BackupDashboard] attention items:', err);
      setState('failed');
    }
  }, [orgId, view]);

  useEffect(() => {
    void read();
    return () => { latest.current += 1; };
  }, [read]);

  const rows = answer?.data ?? [];
  const total = answer?.pagination.total ?? null;
  const incomplete = answer !== null && (answer.attentionError || answer.attentionTotalIsMinimum);
  // A Retry only for checks that failed: a server that stopped counting stops there again.
  const retry = answer?.attentionError ? () => void read() : undefined;
  // This page is gone, and the pager steps back to the last one.
  const pastEnd = total !== null && total > 0 && view.page > Math.ceil(total / view.size);

  return (
    <Dialog open onClose={onClose} title={t('backupOverviewContent.attentionNeeded')} maxWidth="2xl" className="p-6">
      <h2 className="text-lg font-semibold">{t('backupOverviewContent.attentionNeeded')}</h2>
      <div className="mt-4 max-h-[60vh] space-y-3 overflow-y-auto" data-testid="backup-attention-dialog">
        {state === 'failed' && readView === view ? (
          <ErrorState testId="backup-attention-failed" title={t('backupOverviewContent.attentionUnread')} onRetry={() => void read()} />
        ) : state === 'loading' || readView !== view || pastEnd ? (
          <LoadingState layout="block" testId="backup-attention-loading" />
        ) : rows.length === 0 ? (
          incomplete ? (
            <ErrorState testId="backup-attention-all-unknown" title={t('backupOverviewContent.attentionUnknown')} onRetry={retry} />
          ) : (
            <p className="text-sm text-muted-foreground">{t('backupOverviewContent.noActiveAlertsBackupHealthLooksGood')}</p>
          )
        ) : (
          <>
            {incomplete && (
              <>
                <ErrorState testId="backup-attention-all-partial" title={t('backupOverviewContent.attentionPartial')} onRetry={retry} />
                <p className="text-sm font-medium">
                  {t('backupOverviewContent.attentionShownAtLeast', { shown: formatNumber(rows.length), total: formatNumber(total ?? 0) })}
                </p>
              </>
            )}
            <div className="grid grid-cols-1 gap-3">
              {rows.map((item) => <AttentionEntry key={item.id ?? item.title} item={item} />)}
            </div>
          </>
        )}
      </div>
      <div className="mt-4">
        <ListPager
          testId="backup-attention-pages"
          page={view.page}
          pageSize={view.size}
          total={total}
          pageRowCount={rows.length}
          // A range says "of N", which only a whole list may.
          rowsShown={state !== 'failed' && !incomplete}
          pageSizes={PAGE_SIZES}
          onPageChange={(page) => setView((v) => ({ ...v, page }))}
          onPageSizeChange={(size) => setView({ page: 1, size })}
        />
      </div>
      <div className="mt-4 flex justify-end">
        <button type="button" onClick={onClose} className="h-9 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted">
          {t('common:actions.close')}
        </button>
      </div>
    </Dialog>
  );
}
