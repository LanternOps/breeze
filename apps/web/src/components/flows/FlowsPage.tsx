import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { FlowSummaryDto } from '@breeze/shared';
import { useFlowsGate } from '../../stores/featuresStore';
import { useOrgScope, orgScopeKey } from '../../hooks/useOrgScope';
import { keepHashAcrossOrgSwitch } from '../../lib/orgSwitch';
import { FilterBar } from '../shared/filter';
import { ScopeBadge } from '../shared/ScopeBadge';
import { ObjectList, type ListColumn, type ListSource } from '../shared/list';
import { useListSetChange } from '../shared/list/useListSetChange';
import { loadErrorFromThrown, StateRegion } from '../shared/states';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { usePermissions } from '@/lib/permissions';
import { listFlows, type FlowStatus } from './api';
import { flowFilterFields, flowFilterSupports, flowQuickFilters, flowStatusOf, orgAgnosticFlowsHash } from './flowFilterCatalog';
import { useFlowListActions } from './flowListActions';
import { FlowsUnavailable } from './FlowsUnavailable';
import { useListFocus } from './useListFocus';

/** `read` is not sent: another number is another read of the same rows. */
type FlowQuery = { limit: number; offset: number; status?: FlowStatus; read: number };

/** GET /flows answers this many rows at most; the list also offers 200 a page. */
const MAX_LIMIT = 100;

type FlowPage = { flows: FlowSummaryDto[]; total: number };

/** The rows of one page, in as many requests as the endpoint needs for it. `torn`: the flows changed between them. */
async function readParts({ limit, offset, status }: FlowQuery, signal: AbortSignal): Promise<FlowPage & { torn: boolean }> {
  const part = (from: number) => listFlows({ ...(status && { status }), limit: Math.min(limit, MAX_LIMIT), offset: offset + from });
  const { flows, total } = await part(0);
  const rows = new Map(flows.map((flow) => [flow.id, flow]));
  let deleted = false;
  for (let from = MAX_LIMIT; from < limit && offset + from < total; from += MAX_LIMIT) {
    signal.throwIfAborted(); // the list has moved on: nobody waits for the rest
    const next = await part(from);
    // By id: a flow created between the two requests moves a row into the second one as well.
    for (const flow of next.flows) rows.set(flow.id, flow);
    // On a full page the rows still add up when one of the first request is gone; the total tells.
    deleted ||= next.total < total;
  }
  const torn = limit > MAX_LIMIT && (deleted || rows.size < Math.min(limit, total - offset));
  return { flows: [...rows.values()], total, torn };
}

/** Reads a page whose parts do not fit together once more, and only once: flows that keep changing must not hold the list. */
async function readPage(query: FlowQuery, signal: AbortSignal): Promise<FlowPage> {
  const page = await readParts(query, signal);
  if (!page.torn) return page;
  signal.throwIfAborted();
  return readParts(query, signal);
}

/**
 * Flows list (#5218 W3 PR B). A flow is built in the manual editor (New
 * automation, `/flows/new`, Flows completion W01e #12438), drafted in AI chat,
 * or moved from a Job, then reviewed here. The page is still tagged as a
 * preview, and its empty state explains flows (#12310). New automation needs
 * `automations.write` (UX only: the API re-checks). The list is the shared
 * `ObjectList` (#14661): Enable, Disable and Delete draft act on a selection
 * through `POST /flows/bulk`, each flow with the version the list showed;
 * Enable for one flow opens the enable dialog of its record. It is filtered by
 * one status (`flowFilterCatalog.ts`); the endpoint has no search.
 */
export default function FlowsPage() {
  const { t } = useTranslation('flows');
  const { enabled } = useFlowsGate();
  const { can } = usePermissions();
  const scopeKey = orgScopeKey(useOrgScope());
  // The list stays mounted when it is read again, and with it the bar, the page and the focus.
  const [read, setRead] = useState(0);
  const { ref: listRef, keep: keepFocus } = useListFocus(t('bulk.tableLabel'));
  // Every flow the list has loaded, so a ticked row on another page still has its version.
  const seen = useRef(new Map<string, FlowSummaryDto>());
  const refresh = useCallback(() => {
    setRead((n) => n + 1);
    keepFocus();
  }, [keepFocus]);
  const rowFor = useCallback((id: string) => seen.current.get(id), []);
  const { actions, element: dialogs, notice, dismiss, dismissStale } = useFlowListActions({ rowFor, refresh });

  // A question asked about one list is not answered over another. The rows of the
  // status before stay, with their menus, until the new ones are read: `load` closes what was asked meanwhile.
  useListSetChange(dismiss);
  useEffect(() => dismiss, [scopeKey, dismiss]);
  useEffect(() => keepHashAcrossOrgSwitch(() => orgAgnosticFlowsHash(window.location.hash)), []);

  const shownStatus = useRef<FlowStatus | undefined>(undefined);
  const showStatus = useCallback((status: FlowStatus | undefined) => {
    if (shownStatus.current !== status) dismissStale();
    shownStatus.current = status;
  }, [dismissStale]);

  const fields = useMemo(() => flowFilterFields(t), [t]);
  const quickFilters = useMemo(() => flowQuickFilters(t), [t]);
  const supports = useMemo(() => flowFilterSupports(t), [t]);

  const source = useMemo<ListSource<FlowSummaryDto, FlowQuery>>(
    () => ({
      kind: 'server',
      supports,
      toServerQuery: (state) => ({
        limit: state.pageSize,
        offset: (state.page - 1) * state.pageSize,
        status: flowStatusOf(state.filter),
        read,
      }),
      load: async (q, signal) => {
        try {
          const res = await readPage(q, signal);
          // An older answer says nothing about the rows of a newer one.
          if (!signal.aborted) {
            for (const flow of res.flows) seen.current.set(flow.id, flow);
            showStatus(q.status);
          }
          return { rows: res.flows, total: res.total };
        } catch (err) {
          if (typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError') throw err;
          // The error takes the old rows away as well.
          if (!signal.aborted) showStatus(q.status);
          // A failed LIST is not "you have no flows", and a refusal is not a fault: say which.
          const failure = loadErrorFromThrown(err);
          throw failure && failure.kind !== 'forbidden' ? { ...failure, message: t('errors.loadFailed') } : failure;
        }
      },
    }),
    [t, supports, read, showStatus],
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
    return <StateRegion label={t('title')}><FlowsUnavailable /></StateRegion>;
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
              {t('flowEditor.titleNew')}
            </a>
          )}
        </div>
      </header>

      {notice}

      <div ref={listRef} className="focus:outline-none">
        <ObjectList<FlowSummaryDto, FlowQuery>
          listId="flows"
          label={t('bulk.tableLabel')}
          object={t('common:stateParts.objects.flows')}
          columns={columns}
          defaultColumns={['name', 'owner', 'status', 'tier', 'trigger', 'updated']}
          source={source}
          getRowId={(flow) => flow.id}
          getRowLabel={(flow) => flow.name}
          actions={actions}
          // What was ticked was ticked before the action.
          selectionKey={String(read)}
          toolbar={(list) => (
            <FilterBar
              state={{ ...list, listKey: scopeKey }}
              fields={fields}
              quickFilters={quickFilters}
              supports={supports}
              search={false}
              // The endpoint takes one condition.
              advanced={false}
              testId="flows-filter-bar"
            />
          )}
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
      </div>
      {dialogs}
    </div>
  );
}
