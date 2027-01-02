import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { Plus } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { useMayChange } from '../settings/PermissionFieldset';
import { PageHeader } from '../shared/PageHeader';
import { ResponsiveTable, DataCard } from '../shared/ResponsiveTable';
import { ScopeBadge } from '../shared/ScopeBadge';
import { ListPager } from '../shared/list/ListPager';
import { ListSortSelect } from '../shared/list/ListSortSelect';
import { SortableTh } from '../shared/SortableTh';
import { useSortedPages } from '../settings/useSortedPages';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { listToolSources, type ToolSourceDto } from './api';
import { ToolSourceDialog, ToolSourceForm } from './ToolSourceForm';
import { useToolSourceActions } from './useToolSourceActions';
import { StatusChip, formatDiscoveredAt } from './statusChip';

const NONE: ToolSourceDto[] = [];

/**
 * Tool sources list (#5216 W01 PR C). A row re-discovers, edits or deletes its
 * source; a source's tools live on its detail page.
 */
export default function ToolSourcesPage() {
  const mayAdd = useMayChange('tool_sources', 'write');
  const { t } = useTranslation('toolSources');
  const [sources, setSources] = useState<ToolSourceDto[] | null>(null);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setSources(await listToolSources(fetchWithAuth));
    } catch (err) {
      // A failed LIST is not a mutation, so it does not go through runAction —
      // but it must still be visible rather than an eternal empty state.
      setLoadError(loadErrorFromThrown(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = sources ?? NONE;
  const kindLabel = (source: ToolSourceDto) => (source.kind === 'openapi' ? t('form.kindOpenapi') : t('form.kindMcp'));
  const list = useSortedPages({
    rows,
    testId: 'tool-sources',
    valueOf: {
      name: (source) => source.name,
      kind: kindLabel,
      status: (source) => t(/* i18n-dynamic */ `detail.status.${source.status}`),
      tools: (source) => source.toolCount,
      discovered: (source) => (source.lastDiscoveredAt ? Date.parse(source.lastDiscoveredAt) : null),
    },
  });
  const columns = [
    list.column('name', t('list.name')),
    list.column('kind', t('list.kind')),
    list.column('status', t('list.status')),
    list.column('tools', t('list.tools')),
    list.column('discovered', t('list.lastDiscovered')),
  ];
  /** An active source keeps a note when a discovery found an enabled tool gone; its page names the tool. */
  const statusOf = (source: ToolSourceDto) => (
    <>
      <StatusChip status={source.status} lastError={source.lastError} />
      {source.status === 'active' && source.lastError && (
        <a
          href={`/settings/tool-sources/${source.id}`}
          className="inline-flex rounded-full bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning-ink hover:underline"
          data-testid={`tool-source-tool-missing-${source.id}`}
        >
          {t('list.toolMissing')}
        </a>
      )}
    </>
  );
  const discoveredText = (source: ToolSourceDto) =>
    isDiscovering(source.id) ? t('detail.discovering') : formatDiscoveredAt(source.lastDiscoveredAt) ?? t('list.never');
  const { menu, dialogs, isDiscovering } = useToolSourceActions({
    // The answer to an edit does not count the source's tools.
    onSaved: (saved) => setSources((list) => list?.map((row) => (row.id === saved.id
      ? { ...saved, toolCount: row.toolCount, enabledToolCount: row.enabledToolCount }
      : row)) ?? null),
    onRead: (now) => setSources((list) => list?.map((row) => (row.id === now.id ? now : row)) ?? null),
    onDeleted: (id) => setSources((list) => list?.filter((row) => row.id !== id) ?? null),
  });

  return (
    <div className="space-y-4 p-4" data-testid="tool-sources-page">
      <PageHeader title={t('title')} description={t('subtitle')} actions={mayAdd && (
        <button
          type="button"
          data-testid="tool-sources-add"
          className="flex h-9 items-center gap-1 rounded-md bg-primary px-3 text-sm text-primary-foreground"
          onClick={() => setCreating(true)}
        >
          <Plus className="h-4 w-4" />
          {t('list.add')}
        </button>
      )} />

      <StateRegion label={t('title')}>
      {loadError ? (
        <LoadErrorState error={loadError} onRetry={() => void load()} title={t('list.loadFailed')} testId="tool-sources-error" />
      ) : sources === null ? (
        <LoadingState layout="rows" columns={5} testId="tool-sources-loading" />
      ) : rows.length === 0 ? (
        <div data-testid="tool-sources-empty" className="rounded-md border border-dashed p-8 text-center">
          <p className="font-medium">{t('empty.title')}</p>
          <p className="mt-1 text-sm text-muted-foreground">{t('empty.body')}</p>
        </div>
      ) : (
        <div>
        <ListSortSelect
          {...list.sortSelect}
          className="sm:hidden"
          options={columns.map(({ sortKey, label }) => ({ key: sortKey, label }))}
        />
        <ResponsiveTable
          table={
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  {columns.map((column) => <SortableTh key={column.sortKey} {...column} className="p-2" />)}
                  <th className="p-2"><span className="sr-only">{t('common:labels.actions')}</span></th>
                </tr>
              </thead>
              <tbody>
                {list.pageRows.map((source) => (
                  <tr key={source.id} data-testid={`tool-source-row-${source.id}`} className="border-t">
                    <td className="p-2">
                      <a className="font-medium hover:underline" href={`/settings/tool-sources/${source.id}`}>
                        {source.name}
                      </a>
                      <div className="mt-1 flex items-center gap-2">
                        <span className="font-mono text-xs text-muted-foreground">{source.slug}</span>
                        <ScopeBadge orgId={source.orgId} partnerId={source.partnerId} isSystem={false} />
                      </div>
                    </td>
                    <td className="p-2">{kindLabel(source)}</td>
                    <td className="p-2"><div className="flex flex-wrap items-center gap-1">{statusOf(source)}</div></td>
                    <td className="p-2">
                      {t('list.toolCount', { enabled: source.enabledToolCount, total: source.toolCount })}
                    </td>
                    <td className="p-2">{discoveredText(source)}</td>
                    <td className="p-2 text-right">{menu(source)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          }
          cards={
            <>
              {list.pageRows.map((source) => (
                <DataCard key={source.id}>
                  <div className="flex items-start justify-between gap-2">
                    <a className="min-w-0 break-words font-medium hover:underline" href={`/settings/tool-sources/${source.id}`}>
                      {source.name}
                    </a>
                    {menu(source)}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span className="font-mono">{source.slug}</span>
                    <ScopeBadge orgId={source.orgId} partnerId={source.partnerId} isSystem={false} />
                    {statusOf(source)}
                    <span>{t('list.toolCount', { enabled: source.enabledToolCount, total: source.toolCount })}</span>
                    {isDiscovering(source.id) && <span>{t('detail.discovering')}</span>}
                  </div>
                </DataCard>
              ))}
            </>
          }
        />
        {list.pager && <ListPager {...list.pager} />}
        </div>
      )}
      </StateRegion>

      {dialogs}
      {creating && (
        <ToolSourceDialog onClose={() => setCreating(false)} title={t('form.create')}>
          {(form) => <ToolSourceForm
            {...form}
            source={null}
            onSaved={(saved) => {
              setCreating(false);
              // Straight to the detail page: a freshly created source has a
              // discovery job queued and nothing to show in the list yet.
              void navigateTo(`/settings/tool-sources/${saved.id}`);
            }}
          />}
        </ToolSourceDialog>
      )}
    </div>
  );
}
