import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ListPageSize } from '@breeze/shared';
import { ListFetchError } from '../../lib/fetchAllPages';
import { Dialog } from '../shared/Dialog';
import { ListPager } from '../shared/list';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { OverdueDeviceRow } from './OverdueDeviceRow';
import { fetchOverduePage, type OverdueRow } from './overdueDevices';
import '../../lib/i18n';

const PAGE_SIZES: readonly ListPageSize[] = [25, 50, 100];

/** Every overdue device of the organization, page by page. Mount it only while it is open. */
export function OverdueDevicesDialog({ orgId, onClose }: { orgId: string | undefined; onClose: () => void }) {
  const { t } = useTranslation('backup');
  const [view, setView] = useState<{ page: number; size: ListPageSize }>({ page: 1, size: 25 });
  const [rows, setRows] = useState<OverdueRow[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  // What `rows` and `state` are about: another page is loading until its read begins.
  const [readView, setReadView] = useState(view);
  const latest = useRef(0);

  const read = useCallback(async () => {
    const mine = ++latest.current;
    setState('loading');
    setReadView(view);
    try {
      const body = await fetchOverduePage(view.page, view.size, orgId);
      if (mine !== latest.current) return;
      setRows(body.data);
      setTotal(body.pagination.total);
      setState('ready');
    } catch (err) {
      if (mine !== latest.current) return;
      if (err instanceof ListFetchError && err.status === 401) return; // the auth redirect handles it
      console.error('[BackupDashboard] overdue devices:', err);
      setState('failed');
    }
  }, [orgId, view]);

  useEffect(() => {
    void read();
    return () => { latest.current += 1; };
  }, [read]);

  // This page is gone, and the pager steps back to the last one.
  const pastEnd = total !== null && total > 0 && view.page > Math.ceil(total / view.size);

  return (
    <Dialog open onClose={onClose} title={t('backupOverviewContent.overdueAllTitle')} maxWidth="2xl" className="p-6">
      <h2 className="text-lg font-semibold">{t('backupOverviewContent.overdueAllTitle')}</h2>
      <div className="mt-4 max-h-[60vh] space-y-3 overflow-y-auto" data-testid="backup-overdue-dialog">
        {state === 'failed' && readView === view ? (
          <ErrorState testId="backup-overdue-failed" title={t('backupOverviewContent.overdueUnknown')} onRetry={() => void read()} />
        ) : state === 'loading' || readView !== view || pastEnd ? (
          <LoadingState layout="block" testId="backup-overdue-loading" />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('backupOverviewContent.allDevicesAreOnScheduleNothingOverdue')}</p>
        ) : (
          rows.map((device) => <OverdueDeviceRow key={device.id} device={device} />)
        )}
      </div>
      <div className="mt-4">
        <ListPager
          testId="backup-overdue-pages"
          page={view.page}
          pageSize={view.size}
          total={total}
          pageRowCount={rows.length}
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
