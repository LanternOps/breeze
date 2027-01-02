import '@/lib/i18n';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { LucideIcon } from 'lucide-react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useOrgStore } from '../../stores/orgStore';
import { RowOrganization, useShowRowOrganization } from '../security/RowOrganization';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import {
  type ElevationFlowType,
  type ElevationRequest,
  type ElevationStatus,
  FLOW_ICONS,
  FLOW_KEYS,
  STATUS_KEYS,
  statusBadgeClass,
} from './types';
import { requestTarget } from './requestTarget';
import { DeviceCell } from '../shared/list';
import { STICKY_HEAD_SHADE } from '../shared/list/parts';
import { CardActions, DataCard } from '../shared/ResponsiveTable';

/**
 * Shared presentational vocabulary for the /pam console. Class constants and
 * tiny components only — no data fetching, no state of its own. Table/button/input chrome
 * mirrors the security pages (AntivirusPage, AdminAuditPage) so PAM reads as
 * part of the same product surface.
 */

export const tableWrapClass = 'overflow-x-auto rounded-lg border bg-card shadow-xs';
export const tableClass = 'min-w-full divide-y text-sm';
export const theadClass = 'bg-muted/40';
export const theadRowClass = 'text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground';
export const thClass = 'px-4 py-3 font-semibold';
export const tbodyClass = 'divide-y';
export const rowClass = 'transition-colors hover:bg-muted/40';
export const tdClass = 'px-4 py-3';
/**
 * The cells of the device and of the user have a limit, so that the status stays in view. The name of a
 * user wraps: after a long domain its end is what tells two people apart.
 */
export const tdDeviceClass = `${tdClass} max-w-[200px] font-medium 2xl:max-w-72`;
export const tdUserClass = `${tdClass} min-w-36 max-w-[160px] wrap-anywhere 2xl:max-w-60`;
/** The column with the row's actions stays in view while a narrow table scrolls sideways. */
export const thActionsClass = `${thClass} sticky right-0 ${STICKY_HEAD_SHADE}`;
export const tdActionsClass = `${tdClass} sticky right-0 bg-card whitespace-nowrap text-right`;
/** Below each other until the table is wide, so that they leave room for the row. */
export const actionsClass = 'inline-flex flex-col items-end gap-1.5 2xl:flex-row 2xl:items-center';

export const inputClass = 'w-full rounded-md border bg-background px-3 py-2 text-sm shadow-xs';
/** Denser input for long forms (the rule modal) where vertical space is scarce. */
export const inputCompactClass = 'w-full rounded-md border bg-background px-3 py-1.5 text-sm shadow-xs';
export const selectClass = 'h-9 rounded-md border bg-background px-2.5 text-sm shadow-xs';

export const btnPrimaryClass =
  'inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground shadow-xs transition-colors hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-primary';
export const btnOutlineClass =
  'inline-flex items-center gap-1.5 rounded-md border bg-card px-2.5 py-1.5 text-xs font-medium shadow-xs transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-card';
export const btnOutlineDestructiveClass =
  'inline-flex items-center gap-1.5 rounded-md border border-destructive/40 bg-card px-2.5 py-1.5 text-xs font-medium text-destructive shadow-xs transition-colors hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-50';
export const btnGhostClass =
  'inline-flex items-center gap-1.5 rounded-md border bg-card px-3 py-2 text-sm font-medium shadow-xs transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-card';

/** Whether a row says whose it is: not with one organization in view, nor for who has only one. */
export function useSeveralOrganizations(): boolean {
  const all = useShowRowOrganization();
  const count = useOrgStore((s) => s.organizations.length);
  return all && count !== 1;
}

/** The device of a request with its organization under it, so that a long name takes no room from the status. */
export function RequestDevice({ request: r, showOrg }: { request: ElevationRequest; showOrg: boolean }) {
  return (
    <>
      <DeviceCell
        device={{ id: r.deviceId, name: deviceDisplayLabel(r.deviceDisplayName, r.deviceHostname, r.deviceId), hostname: r.deviceHostname }}
        showOrg={false}
      />
      {showOrg && <div className="truncate text-xs"><RowOrganization orgId={r.orgId} /></div>}
    </>
  );
}

/** On a card nothing is cut: a name or a path goes on in the next line. */
const READ_WHOLE = '[&_.truncate]:line-clamp-none [&_.truncate]:whitespace-normal [&_.truncate]:[word-break:normal]';

/** A row on a phone: what it is about, its fields, and the same buttons as in the table. */
export function RowCard({ id, testId, title, actions, children }: {
  id: string;
  testId: string;
  title: ReactNode;
  /** Null for a person or a row without any: then no bar is drawn. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <li data-testid={testId}>
      <DataCard rowId={id} className={READ_WHOLE}>
        <div className="font-medium">{title}</div>
        <div className="mt-2 space-y-1">{children}</div>
        {actions && <CardActions className="flex flex-wrap justify-end gap-2">{actions}</CardActions>}
      </DataCard>
    </li>
  );
}

/** The cards of a list, for `ResponsiveTable`. */
export function RowCards({ children }: { children: ReactNode }) {
  return <ul role="list" className="space-y-2">{children}</ul>;
}

/** Who asks for what on which device: what a button of the request's row adds to its name. */
export function requestName(t: TFunction, r: ElevationRequest): string {
  return [r.subjectUsername, requestTarget(t, r), deviceDisplayLabel(r.deviceDisplayName, r.deviceHostname, r.deviceId)].filter(Boolean).join(', ');
}

/** Inline error banner (role=alert), shared shape across every PAM surface. */
export function ErrorAlert({ children }: { children: ReactNode }) {
  return (
    <div
      role="alert"
      className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
    >
      {children}
    </div>
  );
}

/**
 * Skeleton placeholder for a loading table: header band plus shimmering rows.
 * `label` is announced to screen readers (reuses each tab's existing
 * "Loading …" copy) but not painted — skeletons carry the visual signal.
 */
export function TableSkeleton({ rows = 5, label }: { rows?: number; label: string }) {
  return (
    <div role="status" aria-live="polite" className={tableWrapClass}>
      <span className="sr-only">{label}</span>
      <div className="bg-muted/40 px-4 py-3">
        <div className="skeleton h-3 w-48" />
      </div>
      <div className="divide-y">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex items-center gap-6 px-4 py-3.5">
            <div className="skeleton h-3.5 w-32" />
            <div className="skeleton h-3.5 w-24" />
            <div className="skeleton h-3.5 min-w-0 flex-1" />
            <div className="skeleton h-5 w-20 rounded-full" />
          </div>
        ))}
      </div>
    </div>
  );
}

/** Dashed empty-state card: icon chip, title, supporting copy, optional extras. */
export function EmptyState({
  icon: Icon,
  title,
  description,
  children,
  testId,
  headingLevel = 2,
}: {
  icon: LucideIcon;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  testId?: string;
  /** 3 under a section that has a heading of its own. */
  headingLevel?: 2 | 3;
}) {
  const Heading = `h${headingLevel}` as const;
  return (
    <div
      className="rounded-lg border border-dashed bg-card px-6 py-10 text-center"
      {...(testId ? { 'data-testid': testId } : {})}
    >
      <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-muted">
        <Icon className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
      </div>
      <Heading className="mt-3 text-sm font-semibold">{title}</Heading>
      {description && (
        <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">{description}</p>
      )}
      {children}
    </div>
  );
}

/** Rounded status pill; colors come from types.statusBadgeClass. */
export function StatusBadge({ status }: { status: ElevationStatus }) {
  const { t } = useTranslation('security');
  return (
    <span
      className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${statusBadgeClass(status)}`}
    >
      {t(/* i18n-dynamic */ STATUS_KEYS[status])}
    </span>
  );
}

/** Compact risk-tier chip for AI tool actions (tier ≥3 reads as destructive). */
export function RiskTierBadge({
  tier,
  testId,
  title,
}: {
  tier: number;
  testId: string;
  title: string;
}) {
  return (
    <span
      data-testid={testId}
      title={title}
      className={cn(
        'inline-flex shrink-0 rounded px-1 py-0.5 text-[10px] font-semibold',
        tier >= 3
          ? 'bg-red-500/15 text-red-600 dark:text-red-400'
          : 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
      )}
    >
      T{tier}
    </span>
  );
}

/** Flow icon + label pair used by the Requests and Audit flow cells. */
export function FlowCell({ flowType }: { flowType: ElevationFlowType }) {
  const { t } = useTranslation('security');
  const FlowIcon = FLOW_ICONS[flowType];
  return (
    <span className="inline-flex items-center gap-1.5">
      <FlowIcon aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />
      {t(/* i18n-dynamic */ FLOW_KEYS[flowType])}
    </span>
  );
}

/**
 * Prev/next pager. Labels arrive as props so each tab keeps its existing
 * translation keys. The buttons are never `disabled`, which would drop the
 * focus of the one that was pressed; the page is read out when it changes.
 */
export function Pager({
  page,
  totalPages,
  onPrev,
  onNext,
  prevLabel,
  nextLabel,
  pageLabel,
}: {
  page: number;
  totalPages: number;
  onPrev: () => void;
  onNext: () => void;
  prevLabel: string;
  nextLabel: string;
  pageLabel: string;
}) {
  if (totalPages <= 1) return null;
  const atStart = page <= 1;
  const atEnd = page >= totalPages;
  return (
    <div className="flex items-center justify-end gap-2 text-sm">
      <button type="button" aria-disabled={atStart || undefined} onClick={() => { if (!atStart) onPrev(); }} className={btnOutlineClass}>
        <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
        {prevLabel}
      </button>
      <span role="status" className="px-1 text-xs tabular-nums text-muted-foreground">{pageLabel}</span>
      <button
        type="button"
        aria-disabled={atEnd || undefined}
        onClick={() => { if (!atEnd) onNext(); }}
        className={btnOutlineClass}
      >
        {nextLabel}
        <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

// Moved to shared/Switch.tsx; re-exported so existing `pam/ui` imports keep working.
export { Switch } from '../shared/Switch';

/** Visible dialog header (h2 + optional subtitle) wired for aria-labelledby. */
export function DialogHeader({
  id,
  title,
  subtitle,
}: {
  id: string;
  title: string;
  subtitle?: ReactNode;
}) {
  return (
    <div className="border-b px-6 py-4">
      <h2 id={id} className="text-base font-semibold">
        {title}
      </h2>
      {subtitle && <p className="mt-0.5 text-sm text-muted-foreground">{subtitle}</p>}
    </div>
  );
}
