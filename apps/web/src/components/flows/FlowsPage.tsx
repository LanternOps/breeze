import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { FlowSummaryDto } from '@breeze/shared';
import { useFlowsGate } from '../../stores/featuresStore';
import { ScopeBadge } from '../shared/ScopeBadge';
import { ObjectList, type ListColumn, type ListSource } from '../shared/list';
import { loadErrorFromThrown } from '../shared/states';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { usePermissions } from '@/lib/permissions';
import { listFlows } from './api';
import { useFlowListActions } from './flowListActions';

type FlowQuery = { limit: number; offset: number };

/**
 * Flows list (#5218 W3 PR B). A flow is built in the manual editor (New
 * automation, `/flows/new`, Flows completion W01e #12438), drafted in AI chat,
 * or moved from a Job, then reviewed here. The page is still tagged as a
 * preview, and its empty state explains flows (#12310). New automation needs
 * `automations.write` (UX only: the API re-checks). The list is the shared
 * `ObjectList` (#14661): Enable, Disable and Delete draft act on a selection
 * through `POST /flows/bulk`, each flow with the version the list showed;
 * Enable for one flow opens the enable dialog of its record.
 */
export default function FlowsPage() {
  const { t } = useTranslation('flows');
  const { enabled, loaded } = useFlowsGate();
  const { can } = usePermissions();
  const [reloadKey, setReloadKey] = useState(0);
  // Every flow the list has loaded, so a ticked row on another page still has its version.
  const seen = useRef(new Map<string, FlowSummaryDto>());
  const refresh = useCallback(() => setReloadKey((k) => k + 1), []);
  const rowFor = useCallback((id: string) => seen.current.get(id), []);
  const { actions, element: dialogs, notice } = useFlowListActions({ rowFor, refresh });

  const source = useMemo<ListSource<FlowSummaryDto, FlowQuery>>(
    () => ({
      kind: 'server',
      toServerQuery: (state) => ({ limit: state.pageSize, offset: (state.page - 1) * state.pageSize }),
      load: async (q) => {
        try {
          const res = await listFlows({ limit: q.limit, offset: q.offset });
          for (const flow of res.flows) seen.current.set(flow.id, flow);
          return { rows: res.flows, total: res.total };
        } catch (err) {
          if (typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError') throw err;
          // A failed LIST is not "you have no flows", and a refusal is not a fault: say which.
          const failure = loadErrorFromThrown(err);
          throw failure && failure.kind !== 'forbidden' ? { ...failure, message: t('errors.loadFailed') } : failure;
        }
      },
    }),
    [t],
  );

  const columns = useMemo<ListColumn<FlowSummaryDto>[]>(
    () => [
      {
        id: 'name',
        label: t('list.name'),
        locked: true,
        card: 'title',
        cell: (flow) => (
          <>
            <a className="font-medium hover:underline" href={`/flows/${flow.id}`}>{flow.name}</a>
            <div className="font-mono text-xs text-muted-foreground">{flow.slug}</div>
          </>
        ),
        exportValue: (flow) => flow.name,
      },
      {
        id: 'owner',
        label: t('list.owner'),
        card: 'field',
        cell: (flow) => <ScopeBadge orgId={flow.orgId} partnerId={flow.partnerId} isSystem={false} />,
      },
      {
        id: 'status',
        label: t('list.status'),
        card: 'subtitle',
        cell: (flow) => (
          <div className="flex flex-wrap items-center gap-1">
            <span className="rounded bg-muted px-1.5 py-0.5 text-xs" data-testid={`flow-status-${flow.id}`}>
              {t(/* i18n-dynamic */ `status.${flow.status}`)}
            </span>
            {/* W05 (#5220): a monthly cap refuses runs without pausing the flow, so the list says so. */}
            {flow.lastAdmissionRefusal && (
              <span
                className="rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                title={t(/* i18n-dynamic */ `usage.refused.${flow.lastAdmissionRefusal.code}`)}
                data-testid={`flow-refused-${flow.id}`}
              >
                {t('usage.refusedBadge')}
              </span>
            )}
          </div>
        ),
        exportValue: (flow) => flow.status,
      },
      { id: 'tier', label: t('list.tier'), card: 'field', cell: (flow) => t('step.tier', { tier: flow.effectiveTier }) },
      {
        id: 'trigger',
        label: t('list.trigger'),
        card: 'field',
        cell: (flow) =>
          (flow.triggerTypes ?? [flow.triggerType])
            .map((type) => t(/* i18n-dynamic */ `trigger.${type}`, { defaultValue: type }))
            .join(', '),
      },
      { id: 'updated', label: t('list.updated'), card: 'field', cell: (flow) => formatDateTime(flow.updatedAt) },
    ],
    [t],
  );

  if (!enabled) {
    // Unknown (still loading /config) renders nothing; known-disabled is a 404 surface.
    return loaded ? (
      <p className="p-4 text-sm text-muted-foreground" data-testid="flow-not-found">{t('errors.notFound')}</p>
    ) : null;
  }

  return (
    <div className="space-y-4 p-4" data-testid="flows-page">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold">
            {t('title')}
            <span
              data-testid="flows-preview-tag"
              className="rounded border px-1.5 py-0.5 text-xs font-medium text-muted-foreground"
            >
              {t('common:nav.previewTag')}
            </span>
          </h1>
          <p className="max-w-2xl text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <a className="text-sm text-primary hover:underline" href="/settings/flow-limits" data-testid="flows-limits-link">
            {t('usage.limitsLink')}
          </a>
          {can('automations', 'write') && (
            <a
              className="rounded bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground"
              href="/flows/new"
              data-testid="flows-new"
            >
              {t('scripts:automationsPage.actions.new')}
            </a>
          )}
        </div>
      </header>

      {notice}

      <ObjectList<FlowSummaryDto, FlowQuery>
        key={reloadKey}
        listId="flows"
        label={t('bulk.tableLabel')}
        columns={columns}
        defaultColumns={['name', 'owner', 'status', 'tier', 'trigger', 'updated']}
        source={source}
        getRowId={(flow) => flow.id}
        getRowLabel={(flow) => flow.name}
        actions={actions}
        states={{
          empty: (
            <div data-testid="flow-empty" className="rounded-md border border-dashed p-8 text-center">
              <p className="font-medium">{t('empty.title')}</p>
              <p className="mx-auto mt-1 max-w-2xl text-sm text-muted-foreground">{t('empty.body')}</p>
              <p className="mx-auto mt-2 max-w-2xl text-sm text-muted-foreground">{t('empty.how')}</p>
              <a
                href="/jobs"
                data-testid="flow-empty-jobs-link"
                className="mt-3 inline-block text-sm font-medium text-primary hover:underline"
              >
                {t('empty.jobsLink')}
              </a>
            </div>
          ),
        }}
        testId="flow"
      />
      {dialogs}
    </div>
  );
}
