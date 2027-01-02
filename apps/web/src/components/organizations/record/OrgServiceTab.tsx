import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, LayoutTemplate } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import DeliverableForm from '@/components/deliverables/DeliverableForm';
import DeliverableTable from '@/components/deliverables/DeliverableTable';
import OccurrenceDrawer from '@/components/deliverables/OccurrenceDrawer';
import ApplyTemplateModal from '@/components/deliverables/ApplyTemplateModal';
import { listDeliverables, unwrapData, type Deliverable } from '@/lib/api/serviceDeliverables';
import { formatDate } from '@/components/billing/shared/format';
import { ActionError } from '@/lib/runAction';
import { useLatest, type OrgFetch } from './orgRecordFetch';
import { usePermissions } from '@/lib/permissions';
import { useStableT } from '@/lib/i18n/useStableT';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { useHashParam } from '@/lib/useHashParam';

const UPCOMING_WINDOW_DAYS = 90;
/** More of them would push the list with its search and filters screens down. */
const UPCOMING_FIRST = 10;

interface ContractOption {
  id: string;
  name: string;
  startDate?: string | null;
}

/** A failed load keeps the server's message so the tab can say WHY. */
interface LoadFailure {
  failed: true;
  message: string;
}

/** The contract list a new deliverable can be filed under: still loading, the
 *  options, or a failure the form must refuse to save through. */
type ContractsState = 'loading' | 'failed' | ContractOption[];

/** `listContractsQuerySchema` caps `limit` at 100; the org is appended by the
 *  record's `orgFetch` (`orgIdOverride`, orgRecordFetch.ts). */
const CONTRACTS_PATH = '/contracts?limit=100&includeTotal=true';

function failureFrom(err: unknown, fallback: string): LoadFailure {
  const message = err instanceof ActionError && err.message ? err.message : fallback;
  return { failed: true, message };
}

/** Today as ISO `YYYY-MM-DD` in local time — `nextDue` is a date, not an instant. */
function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

/**
 * Deliverables due inside the next `UPCOMING_WINDOW_DAYS`, soonest first.
 * ISO dates compare lexicographically, so no Date parsing is needed — and
 * none of the timezone drift that comes with it.
 */
export function upcomingWithin(rows: Deliverable[], today: string, days: number): Deliverable[] {
  const until = addDaysIso(today, days);
  return rows
    .filter((r): r is Deliverable & { nextDue: string } => !!r.nextDue && r.nextDue >= today && r.nextDue <= until)
    .sort((a, b) => a.nextDue.localeCompare(b.nextDue) || a.name.localeCompare(b.name));
}

/**
 * The organization record's Service tab (#5573 W01): every deliverable the
 * org is owed, grouped by contract, with what falls due in the next 90 days
 * pulled out on top.
 *
 * Every request goes through the record's `orgFetch` — the tab is pinned to
 * the org in the URL, never to the OrgSwitcher (see orgRecordFetch.ts).
 */
export default function OrgServiceTab({ orgId, orgFetch }: { orgId: string; orgFetch: OrgFetch }) {
  const { t } = useTranslation('deliverables');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [rows, setRows] = useState<Deliverable[] | LoadFailure | null>(null);
  const [contracts, setContracts] = useState<ContractsState>('loading');
  const [contractsTotal, setContractsTotal] = useState<number | undefined>(undefined);
  const [adding, setAdding] = useState(false);
  const [applyingTemplate, setApplyingTemplate] = useState(false);
  const [selected, setSelected] = useState<Deliverable | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const latest = useLatest<Deliverable[] | LoadFailure>();

  const load = useCallback(async () => {
    const result = await latest.run(
      listDeliverables(orgFetch, orgId).catch((err: unknown): LoadFailure => {
        console.error('[OrgServiceTab] failed to load deliverables', err);
        return failureFrom(err, stableT('errors.loadFailed'));
      }),
    );
    if (result === undefined) return;
    setRows(result);
  }, [latest, orgFetch, orgId, stableT]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  // Contract options for the add form's picker, loaded once per org. A failed
  // load is NOT an empty list: the form keeps the picker, shows the failure and
  // refuses to save, so a deliverable owed under a contract is never filed
  // standalone by accident.
  useEffect(() => {
    let cancelled = false;
    setContracts('loading');
    setContractsTotal(undefined);
    (async () => {
      try {
        const res = await orgFetch(CONTRACTS_PATH);
        // The total stands beside `data`, which is all that unwrapData gives back.
        const envelope = res.ok ? ((await res.clone().json().catch(() => null)) as { total?: unknown } | null) : null;
        const list = await unwrapData<Array<{ id: string; name: string; startDate?: string | null }>>(res);
        if (cancelled) return;
        setContractsTotal(typeof envelope?.total === 'number' ? envelope.total : undefined);
        setContracts((Array.isArray(list) ? list : []).map((c) => ({ id: c.id, name: c.name, startDate: c.startDate ?? null })));
      } catch (err) {
        console.error('[OrgServiceTab] failed to load contracts', err);
        if (!cancelled) setContracts('failed');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [orgFetch, orgId]);

  const upcoming = useMemo(
    () => (Array.isArray(rows) ? upcomingWithin(rows, todayIso(), UPCOMING_WINDOW_DAYS) : []),
    [rows],
  );

  // In the address, so that it outlives a look at another tab.
  const [upcomingParam, setUpcomingParam] = useHashParam('upcoming');
  const showAll = upcomingParam === 'all';
  const upcomingRef = useRef<HTMLUListElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const toggled = useRef(false);
  useEffect(() => {
    if (!toggled.current) return;
    toggled.current = false;
    // The button went below the rows it brought: the keyboard goes on with the first of them.
    if (showAll) upcomingRef.current?.children[UPCOMING_FIRST]?.querySelector('button')?.focus();
    // Or up with the rows it took away, out of sight.
    else if (toggleRef.current) scrollWithinNearest(toggleRef.current);
  }, [showAll]);

  const { can } = usePermissions();
  const bump = () => setRefreshKey((k) => k + 1);

  return (
    <div data-testid="org-service-tab" className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">{t('section.title')}</h2>
        {can('contracts', 'write') && <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="org-service-apply-template"
            onClick={() => setApplyingTemplate(true)}
            className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
          >
            <LayoutTemplate className="h-4 w-4" aria-hidden="true" />
            {t('templates.actions.apply')}
          </button>
          <button
            type="button"
            data-testid="org-service-add"
            onClick={() => setAdding(true)}
            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {t('actions.add')}
          </button>
        </div>}
      </div>

      {adding && (
        <div className="rounded-lg border bg-card p-4">
          <DeliverableForm
            fetcher={orgFetch}
            orgId={orgId}
            contractOptions={Array.isArray(contracts) ? contracts : []}
            contractsTotal={contractsTotal}
            contractsState={Array.isArray(contracts) ? undefined : contracts}
            onSaved={() => {
              setAdding(false);
              bump();
            }}
            onUnknown={bump}
            onCancel={() => setAdding(false)}
          />
        </div>
      )}

      {applyingTemplate && (
        <ApplyTemplateModal
          fetcher={orgFetch}
          orgId={orgId}
          onApplied={() => {
            setApplyingTemplate(false);
            bump();
          }}
          onClose={() => setApplyingTemplate(false)}
        />
      )}

      <section data-testid="org-service-upcoming" className="rounded-lg border bg-card">
        <header className="border-b px-4 py-2.5">
          <h3 className="text-sm font-semibold">{t('upcoming.title')}</h3>
        </header>
        {rows === null ? (
          <div className="space-y-2 px-4 py-3">
            <div className="h-3 w-3/4 animate-pulse rounded bg-muted" />
            <div className="h-3 w-1/2 animate-pulse rounded bg-muted" />
          </div>
        ) : !Array.isArray(rows) ? (
          <p className="px-4 py-4 text-sm text-destructive" data-testid="org-service-error">{rows.message}</p>
        ) : upcoming.length === 0 ? (
          <p className="px-4 py-4 text-sm text-muted-foreground">{t('upcoming.empty')}</p>
        ) : (
          <>
          <ul ref={upcomingRef} className="divide-y">
            {(showAll ? upcoming : upcoming.slice(0, UPCOMING_FIRST)).map((d) => (
              <li
                key={d.id}
                // Below `sm` the contract stands under the name: beside it, a long one leaves the name no width.
                className="flex flex-col px-4 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between sm:gap-3"
              >
                <button
                  type="button"
                  className="min-h-9 min-w-0 text-left font-medium [overflow-wrap:anywhere] hover:underline sm:-my-0.5 sm:min-h-6"
                  onClick={() => setSelected(d)}
                >
                  {d.name}
                </button>
                <span className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere] sm:max-w-[50%] sm:flex-none sm:text-right">
                  {[d.contractName ?? t('group.noContract'), formatDate(d.nextDue)].join(' · ')}
                </span>
              </li>
            ))}
          </ul>
          {upcoming.length > UPCOMING_FIRST && (
            <div className="border-t px-4 py-2">
              <button
                type="button"
                ref={toggleRef}
                onClick={() => {
                  toggled.current = true;
                  setUpcomingParam(showAll ? '' : 'all');
                }}
                className="min-h-9 text-sm font-medium text-primary hover:underline sm:min-h-6"
                data-testid="org-service-upcoming-toggle"
              >
                {showAll ? t('upcoming.showLess') : t('upcoming.showAll', { count: upcoming.length })}
              </button>
            </div>
          )}
          </>
        )}
      </section>

      <DeliverableTable
        fetcher={orgFetch}
        orgId={orgId}
        groupByContract
        selectable
        onSelect={setSelected}
        refreshKey={refreshKey}
      />

      {selected && (
        <OccurrenceDrawer
          fetcher={orgFetch}
          orgId={orgId}
          deliverable={selected}
          onClose={() => setSelected(null)}
          onChanged={bump}
        />
      )}
    </div>
  );
}
