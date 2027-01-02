import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { GripVertical } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatNumber } from '@/lib/i18n/format';
import { usePermissions } from '@/lib/permissions';
import { FALLBACK_STATUS_CLASS, statusColors, statusLabelKeys } from '@/lib/orgStatus';
import { hasUnlinked, purgeCountdownDays, shouldShowDeviceCount, type BoardRow, type ReadinessCapabilities, type ReadinessConnector } from '@/lib/orgReadiness';
import type { Organization } from '@/components/settings/organizationTypes';
import type { Organization as StoreOrganization } from '@/stores/orgStore';
import { EntityLink } from '../../shared/EntityLink';
import type { ListColumn } from '../../shared/list';
import { MissingValue } from '../../shared/states/MissingValue';
import IntegrationBadges from './IntegrationBadges';
import { ReadinessChips } from './ReadinessChips';
import type { ManualOrderApi } from './useManualOrder';

/** `aria-describedby` target for every reorder handle: the page renders one hidden sentence with this id. */
export const REORDER_HINT_ID = 'org-board-reorder-hint';
export const DEFAULT_COLUMNS = ['order', 'name', 'setup', 'account', 'integrations', 'tickets'];

export interface RowMarks {
  highlighted: boolean;
  archived: boolean;
  dragging: boolean;
  dropTarget: boolean;
  /** Undefined where the rows cannot be put in order. */
  draggable?: boolean;
}

/**
 * The name cell, which is always drawn. It marks its row for the page's own styles and for dragging,
 * and brings a highlighted one into view, with the focus on its name.
 */
function NameCell({ marks, children }: { marks: RowMarks; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const { highlighted, archived, dragging, dropTarget, draggable } = marks;
  useLayoutEffect(() => {
    const row = ref.current?.closest<HTMLElement>('[data-focus-row]');
    if (!row) return;
    for (const [name, on] of Object.entries({ highlighted, archived, dragging, dropTarget })) {
      if (on) row.dataset[name] = 'true';
      else delete row.dataset[name];
    }
    // Only a row of the table: a phone card has no place to drop it.
    if (draggable === undefined || row.tagName !== 'TR') row.removeAttribute('draggable');
    else row.draggable = draggable;
  }, [highlighted, archived, dragging, dropTarget, draggable]);
  useEffect(() => {
    const link = highlighted ? ref.current?.querySelector('a') : null;
    if (!link?.closest('tr')) return;
    link.focus();
  }, [highlighted]);
  return <div ref={ref} className="min-w-0">{children}</div>;
}

/** Shown whenever the order can be changed, busy while a change is saved: taking it away would lose the focus on every step. */
function OrderHandle({ org, busy, takeFocus, onMove }: { org: Organization; busy: boolean; takeFocus: boolean; onMove(org: Organization, delta: -1 | 1): void }) {
  const { t } = useTranslation('organizations');
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (takeFocus) ref.current?.focus();
  }, [takeFocus]);
  return (
    <button
      ref={ref}
      type="button"
      data-testid="org-board-drag-handle"
      aria-label={t('orgBoard.reorder.handle', { name: org.name })}
      aria-describedby={REORDER_HINT_ID}
      aria-busy={busy || undefined}
      title={t('orgBoard.reorder.dragToReorder')}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        event.stopPropagation(); // elsewhere in the row these keys go to the next row
        onMove(org, event.key === 'ArrowUp' ? -1 : 1);
      }}
      className="inline-flex min-h-6 min-w-6 cursor-grab items-center justify-center rounded text-muted-foreground transition hover:text-foreground active:cursor-grabbing"
    >
      <GripVertical className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
  );
}

export interface BoardColumnsInput {
  capabilities: ReadinessCapabilities | null;
  connectors: ReadinessConnector[] | null;
  workspaceOrgId: string | null;
  highlightedOrgId: string | null;
  /** The place of each live organization in the partner's own order. */
  places: ReadonlyMap<string, number>;
  /** False where the partner's own order cannot be changed at all (a system session). */
  hasOrder: boolean;
  /** Present only while the rows can be put in order: by their order, with nothing filtered. */
  manualOrder: ManualOrderApi | null;
  onMove(org: Organization, delta: -1 | 1): void;
  /** The organization whose handle takes the focus: it was moved to another page. */
  focusHandleOf: string | null;
}

export function useBoardColumns(input: BoardColumnsInput): ListColumn<BoardRow>[] {
  const { capabilities, connectors, workspaceOrgId, highlightedOrgId, places, hasOrder, manualOrder, onMove, focusHandleOf } = input;
  const { t, i18n } = useTranslation(['organizations', 'settings', 'common']);
  const { can, permissions } = usePermissions();

  // What no order, highlight or drag changes is apart from what they do: another order draws only that again.
  const fixed = useMemo(() => {
    const psaProvider = connectors?.find((c) => c.system === 'psa')?.provider;
    // While its agents are still being removed the server says `offboarding`; the list says archived, as the record does.
    const shownStatus = (org: Organization) => (org.archived === true ? 'archived' : (org.status as StoreOrganization['status']));
    const statusText = (org: Organization) => {
      const key = shownStatus(org);
      return statusLabelKeys[key] ? t(/* i18n-dynamic */ `settings:${statusLabelKeys[key]}`) : org.status;
    };
    const statusPill = (org: Organization) => (
      <span className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-xs font-medium leading-none ${statusColors[shownStatus(org)] ?? FALLBACK_STATUS_CLASS}`}>
        {statusText(org)}
      </span>
    );
    const purgeLine = (org: Organization) => {
      const days = purgeCountdownDays(org.purgeAt);
      if (days === null) return t('organizations:orgBoard.meta.keptIndefinitely');
      if (days <= 0) return t('organizations:orgBoard.meta.purgeToday');
      return t('organizations:orgBoard.meta.purgeCountdown', { count: days });
    };
    /** A number of the row as a link to its tab of the record; text when this person's record has no such tab. */
    const count = (org: Organization, tab: 'devices' | 'sites' | 'tickets', text: string, className?: string) =>
      tab === 'sites' || can(tab, 'read')
        ? <EntityLink kind="org" id={org.id} hash={tab} name={text} tone="muted" className={className} />
        : <span className={className}>{text}</span>;

    const meta = ({ org, readiness }: BoardRow) => {
      const sites = readiness?.setup.sites;
      return (
        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {org.archived === true ? (
            <>
              <span
                data-testid="org-board-archived-badge"
                className={`inline-flex items-center rounded-full border px-1.5 py-0.5 font-medium leading-none ${statusColors.archived}`}
              >
                {statusText(org)}
              </span>
              <span data-testid="org-board-archived-purge">{purgeLine(org)}</span>
            </>
          ) : (
            <>
              {/* Exception-only: `active` is the steady state the other pills are exceptions to. */}
              {org.status !== 'active' && statusPill(org)}
              {/* Marker only, never a pin: at most one row carries it, so it reads as a landmark. */}
              {workspaceOrgId === org.id && (
                <span
                  data-testid="org-board-workspace-marker"
                  className="inline-flex items-center rounded-full border border-primary/30 bg-primary/5 px-1.5 py-0.5 font-medium leading-none text-primary"
                >
                  {t('organizations:orgBoard.meta.workspace')}
                </span>
              )}
              {shouldShowDeviceCount(org.deviceCount) && count(org, 'devices', t('organizations:orgBoard.meta.devices', { count: org.deviceCount }))}
              {typeof sites === 'number' && count(org, 'sites', t('organizations:orgBoard.meta.sites', { count: sites }))}
            </>
          )}
        </span>
      );
    };

    const ticketsCell = (row: BoardRow): ReactNode => {
      if (row.state === 'pending') return <span className="skeleton inline-block h-4 w-10" aria-hidden="true" />;
      if (row.state === 'failed') return <span className="text-xs text-muted-foreground">{t('organizations:orgBoard.chips.unavailable')}</span>;
      const tickets = row.readiness?.tickets;
      if (!tickets) return <MissingValue reason="notApplicable" />;
      return (
        <span className="block" data-testid={`org-board-tickets-${row.org.id}`}>
          {count(
            row.org,
            'tickets',
            t('organizations:orgBoard.tickets.open', { count: tickets.open }),
            `text-sm tabular-nums ${tickets.open === 0 ? 'text-muted-foreground' : 'font-medium text-foreground'}`,
          )}
          {(tickets.awaitingCustomer > 0 || tickets.slaBreached > 0) && (
            <span className="mt-0.5 flex flex-wrap gap-x-2 text-xs">
              {tickets.awaitingCustomer > 0 && (
                <span className="text-muted-foreground">{t('organizations:orgBoard.tickets.awaiting', { count: tickets.awaitingCustomer })}</span>
              )}
              {tickets.slaBreached > 0 && <span className="text-destructive">{t('organizations:orgBoard.tickets.sla', { count: tickets.slaBreached })}</span>}
            </span>
          )}
        </span>
      );
    };

    const contactOf = (row: BoardRow) => row.readiness?.account.primaryContact ?? null;
    const own = (id: string) => ({ id, label: t(/* i18n-dynamic */ `organizations:orgBoard.columns.${id}`), sortKey: id });

    const columns: ListColumn<BoardRow>[] = [
      {
        ...own('setup'),
        exportValue: (row) => row.chips?.setup.length ?? null,
        cell: (row) => <ReadinessChips row={row} section="setup" />,
      },
      {
        ...own('account'),
        exportValue: (row) => (row.chips?.accountApplicable ? row.chips.account.length : null),
        cell: (row) => <ReadinessChips row={row} section="account" />,
      },
      {
        ...own('integrations'),
        available: () => capabilities?.integrations === true,
        // Those with something not linked come together.
        exportValue: (row) => (row.badges === null ? null : hasUnlinked(row.badges) ? 1 : 0),
        cell: (row) => <IntegrationBadges row={row} psaProvider={psaProvider} />,
      },
      {
        ...own('tickets'),
        available: () => capabilities?.tickets === true,
        exportValue: (row) => row.readiness?.tickets?.open ?? null,
        cell: ticketsCell,
      },
      { ...own('status'), exportValue: (row) => statusText(row.org), cell: (row) => statusPill(row.org) },
      {
        ...own('devices'),
        align: 'right',
        exportValue: (row) => row.org.deviceCount ?? null,
        cell: ({ org }) => (shouldShowDeviceCount(org.deviceCount) ? count(org, 'devices', formatNumber(org.deviceCount!)) : <MissingValue reason="unknown" />),
      },
      {
        ...own('sites'),
        align: 'right',
        exportValue: (row) => row.readiness?.setup.sites ?? null,
        cell: ({ org, readiness }) => (typeof readiness?.setup.sites === 'number' ? count(org, 'sites', formatNumber(readiness.setup.sites)) : <MissingValue reason="unknown" />),
      },
      {
        ...own('contact'),
        exportValue: (row) => contactOf(row)?.name ?? contactOf(row)?.email ?? null,
        cell: (row) => {
          const contact = contactOf(row);
          const phone = contact?.phone ?? contact?.mobile;
          if (!contact) return <MissingValue reason={row.state === 'ready' ? 'none' : 'unknown'} />;
          return (
            <span className="flex flex-col">
              {contact.name && <span>{contact.name}</span>}
              {contact.email && <a href={`mailto:${contact.email}`} className="text-muted-foreground hover:underline">{contact.email}</a>}
              {phone && <a href={`tel:${phone}`} className="text-muted-foreground hover:underline">{phone}</a>}
            </span>
          );
        },
      },
    ];
    return { own, meta, columns };
    // `can` is new on every render, and answers from `permissions`.
  }, [t, i18n.language, permissions, capabilities, connectors, workspaceOrgId]);

  const ordering = manualOrder !== null;
  const pending = manualOrder?.reorderPending === true;
  const draggedOrgId = manualOrder?.draggedOrgId ?? null;
  const dragOverOrgId = manualOrder?.dragOverOrgId ?? null;
  const order = useMemo((): ListColumn<BoardRow> => {
    const place = (row: BoardRow) => places.get(row.org.id) ?? null;
    return {
      ...fixed.own('order'),
      card: 'hidden',
      available: () => hasOrder,
      exportValue: place,
      cell: (row) => {
        const at = place(row);
        if (at === null) return null;
        return ordering
          ? <OrderHandle org={row.org} busy={pending} takeFocus={focusHandleOf === row.org.id} onMove={onMove} />
          : <span className="text-muted-foreground">{formatNumber(at)}</span>;
      },
    };
  }, [fixed, places, hasOrder, ordering, pending, focusHandleOf, onMove]);

  const name = useMemo((): ListColumn<BoardRow> => ({
    ...fixed.own('name'),
    locked: true,
    card: 'title',
    exportValue: (row) => row.org.name,
    cell: (row) => (
      <NameCell
        marks={{
          highlighted: highlightedOrgId === row.org.id,
          archived: row.org.archived === true,
          dragging: draggedOrgId === row.org.id,
          dropTarget: dragOverOrgId === row.org.id && draggedOrgId !== row.org.id,
          draggable: ordering ? !pending : undefined,
        }}
      >
        <span title={row.org.name}>
          {/* A long name leaves the other columns their room, also the longer words of German at 1280 px. */}
          <EntityLink kind="org" id={row.org.id} name={row.org.name} testId={`org-board-name-${row.org.id}`} className="font-medium sm:max-w-36 xl:max-w-56 2xl:max-w-xs" />
        </span>
        {fixed.meta(row)}
      </NameCell>
    ),
  }), [fixed, highlightedOrgId, ordering, pending, draggedOrgId, dragOverOrgId]);

  return useMemo(() => [order, name, ...fixed.columns], [order, name, fixed]);
}
