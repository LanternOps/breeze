import { useRef, useState, type JSX, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { PermissionAction, PermissionResource } from '@breeze/shared';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useJwtClaims } from '@/lib/authScope';
import { navigateTo } from '@/lib/navigation';
import { handleActionError } from '@/lib/runAction';
import { useOrgStore } from '@/stores/orgStore';
import { StatusPill } from '../../billing/shared/StatusPill';
import Breadcrumbs, { type BreadcrumbItem } from '../../layout/Breadcrumbs';
import { ActionMenu, type ActionMenuItem } from '../ActionMenu';
import { ConfirmDialog } from '../ConfirmDialog';
import { EntityLink, entityHref, type EntityKind } from '../EntityLink';
import { ScopeBadge } from '../ScopeBadge';
import type { RecordAction, RecordContext, RecordHeaderSpec } from './types';

export interface RecordHeaderProps<T> {
  kind: EntityKind;
  id: string;
  record: T;
  spec: RecordHeaderSpec<T>;
  breadcrumbs?: BreadcrumbItem[];
  can: RecordContext<T>['can'];
  testId: string;
}

const BUTTON =
  'inline-flex min-h-9 items-center rounded-md px-4 py-2 text-sm font-medium bg-primary text-primary-foreground ' +
  'hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

function isPermitted<T>(action: RecordAction<T>, can: RecordContext<T>['can']): boolean {
  if (!action.permission) return true;
  const [resource, verb] = action.permission.split(':');
  return can(resource as PermissionResource, verb as PermissionAction);
}

const isDestructive = <T,>(action: RecordAction<T>): boolean =>
  action.tone ? action.tone === 'destructive' : action.confirm === 'destructive';

function reasonFor<T>(action: RecordAction<T>, record: T): string | null {
  if (action.blockedReason) return action.blockedReason;
  const verdict = action.appliesTo(record);
  return verdict === true ? null : verdict.reason;
}

/**
 * A record's identity and what can be done with it: title, identity line,
 * status, whose it is, facts and banners; one filled primary action, and every
 * other action under More, the destructive ones last and confirmed.
 */
export function RecordHeader<T>({ kind, id, record, spec, breadcrumbs, can, testId }: RecordHeaderProps<T>): JSX.Element {
  const { t } = useTranslation('common');
  const [confirming, setConfirming] = useState<RecordAction<T> | null>(null);
  const [running, setRunning] = useState(false);

  const actions = spec.actions.filter(
    (a) => a.surfaces.includes('record') && isPermitted(a, can) && (!a.visibleFor || a.visibleFor(record)),
  );
  // A destructive action is never the button in front.
  const primary = actions.find((a) => a.primary && !isDestructive(a));
  const others = actions.filter((a) => a !== primary);
  const plain = others.filter((a) => !isDestructive(a));
  const destructive = others.filter(isDestructive);

  const underWay = useRef(new Set<string>());
  const run = async (action: RecordAction<T>): Promise<void> => {
    if (underWay.current.has(action.id)) return; // a second click
    underWay.current.add(action.id);
    try {
      if (action.run) await action.run({ mode: 'ids', ids: [id], facts: [] });
      else if (action.href !== undefined) await navigateTo(action.href); // a link that was confirmed first
    } catch (err) {
      console.error(`[record] action "${action.id}" failed`, err);
      handleActionError(err, t('list.actionFailed'));
    } finally {
      underWay.current.delete(action.id);
    }
  };
  const start = (action: RecordAction<T>) => {
    if (reasonFor(action, record) !== null) return;
    if (isDestructive(action) && action.confirmation !== 'own') setConfirming(action);
    else void run(action);
  };
  const confirmed = async (action: RecordAction<T>) => {
    setRunning(true);
    await run(action);
    setRunning(false);
    setConfirming(null);
  };

  const testIdOf = (action: RecordAction<T>) => action.testId ?? `${testId}-action-${action.id}`;
  const items: ActionMenuItem[] = [...plain, ...destructive].map((action) => {
    const reason = reasonFor(action, record);
    const danger = isDestructive(action);
    // A link follows its href; a destructive one is confirmed first, so it is no plain link.
    const isLink = action.href !== undefined && !danger;
    return {
      id: action.id,
      label: action.label,
      description: reason ?? undefined,
      disabled: reason !== null,
      tone: danger ? 'destructive' : 'default',
      separatorBefore: action === destructive[0] && plain.length > 0,
      testId: testIdOf(action),
      href: isLink ? action.href : undefined,
      onSelect: isLink && !action.run ? undefined : () => start(action),
    };
  });

  const primaryReason = primary ? reasonFor(primary, record) : null;
  const custom = typeof confirming?.confirmation === 'object' ? confirming.confirmation : null;

  return (
    <div className="flex flex-col gap-4">
      {breadcrumbs && <Breadcrumbs items={breadcrumbs} />}
      <header
        data-testid={`${testId}-header`}
        className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between"
      >
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="min-w-0 break-words text-xl font-semibold tracking-tight">{spec.title}</h1>
            {spec.status && (
              <StatusPill role={spec.status.role} label={spec.status.label} testId={`${testId}-status`} />
            )}
            <ScopeOf kind={kind} id={id} scope={spec.scope} testId={testId} />
          </div>
          {spec.identity && spec.identity.length > 0 && (
            <p data-testid={`${testId}-identity`} className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
              {spec.identity.map((entry) => (
                <span key={entry.label} className="min-w-0 break-words">
                  {entry.label}: <span className={entry.mono ? 'break-all font-mono' : undefined}>{entry.value}</span>
                </span>
              ))}
            </p>
          )}
          <ScopeLine scope={spec.scope} testId={testId} />
          {spec.facts && spec.facts.length > 0 && (
            <div data-testid={`${testId}-facts`} className="flex flex-wrap items-center gap-2 pt-1">
              {keyed(spec.facts)}
            </div>
          )}
        </div>
        {(spec.aside || actions.length > 0) && (
          <div data-testid={`${testId}-actions`} className="flex shrink-0 flex-wrap items-center gap-2 md:justify-end">
            {spec.aside}
            {primary && (
              <div className="flex flex-col gap-1">
                {primary.href !== undefined && primaryReason === null ? (
                  <a href={primary.href} className={BUTTON} data-testid={testIdOf(primary)} onClick={primary.run ? () => start(primary) : undefined}>
                    {primary.label}
                  </a>
                ) : (
                  <button
                    type="button"
                    className={BUTTON}
                    aria-disabled={primaryReason !== null || undefined}
                    aria-describedby={primaryReason !== null ? `${testId}-primary-reason` : undefined}
                    onClick={() => start(primary)}
                    data-testid={testIdOf(primary)}
                  >
                    {primary.label}
                  </button>
                )}
                {primaryReason !== null && (
                  <p id={`${testId}-primary-reason`} className="max-w-60 text-xs text-muted-foreground">
                    {primaryReason}
                  </p>
                )}
              </div>
            )}
            <ActionMenu label={t('recordPage.moreActions')} items={items} testId={`${testId}-more`} />
          </div>
        )}
      </header>
      {spec.banners && spec.banners.length > 0 && (
        <div data-testid={`${testId}-banners`} className="space-y-3">
          {keyed(spec.banners)}
        </div>
      )}
      {confirming && (
        <ConfirmDialog
          open
          onClose={() => {
            if (!running) setConfirming(null);
          }}
          onConfirm={() => void confirmed(confirming)}
          title={custom?.title ?? confirming.label}
          message={custom?.message ?? t('recordPage.confirm.message', { name: spec.title })}
          confirmLabel={custom?.confirmLabel ?? confirming.label}
          isLoading={running}
          confirmTestId={`${testId}-confirm`}
          dialogTestId={`${testId}-confirm-dialog`}
        />
      )}
    </div>
  );
}

const keyed = (nodes: ReactNode[]): ReactNode[] => nodes.map((node, i) => <div key={i} className="contents">{node}</div>);

type Scope = RecordHeaderSpec<unknown>['scope'];

const useOrgName = (orgId: string | null): string | undefined =>
  useOrgStore((s) => (orgId === null ? undefined : s.organizations.find((o) => o.id === orgId)?.name));

/** Whose record this is: its organization (and site), or the partner-wide badge. */
function ScopeOf({ kind, id, scope, testId }: { kind: EntityKind; id: string; scope: Scope; testId: string }): JSX.Element | null {
  const claims = useJwtClaims();
  const storeName = useOrgName(scope.orgId);
  // Not every record says: without an organization and without the flag there is nothing to claim.
  if (scope.orgId === null && !scope.partnerWide) return null;
  // The organization's own record does not link to itself.
  if (kind === 'org' && scope.orgId === id) return null;
  const badge = (
    <ScopeBadge
      orgId={scope.partnerWide ? null : scope.orgId}
      // The badge reads only whether there is a partner, not which one.
      partnerId={scope.partnerWide ? 'partner' : null}
      isSystem={false}
      orgName={scope.orgName ?? storeName}
      testId={`${testId}-scope-badge`}
    />
  );
  if (scope.partnerWide || scope.orgId === null) return badge;
  // An organization user cannot open the organization record (it refuses them): plain text for them.
  const linksToOrg = claims.status === 'resolved' && claims.claims.scope !== 'organization';
  return (
    <>
      {linksToOrg ? (
        <a
          href={entityHref('org', scope.orgId)}
          data-testid={`${testId}-org-link`}
          className="rounded-full focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          {badge}
        </a>
      ) : (
        badge
      )}
      {scope.siteId && scope.siteName && (
        <span className="min-w-0 text-sm">
          <EntityLink kind="site" id={scope.siteId} name={scope.siteName} tone="muted" />
        </span>
      )}
    </>
  );
}

/** Says so when the header's organization is not the record's. Nothing while that is loading or failed. */
function ScopeLine({ scope, testId }: { scope: Scope; testId: string }): JSX.Element | null {
  const { t } = useTranslation('common');
  const selected = useOrgScope();
  const storeName = useOrgName(scope.orgId);
  const selectedName = useOrgName(selected.status === 'resolved' ? selected.orgId : null);
  if (scope.partnerWide || scope.orgId === null || selected.status !== 'resolved' || selected.orgId === scope.orgId) return null;
  const orgName = scope.orgName ?? storeName ?? '';
  return (
    <p data-testid={`${testId}-scope-line`} className="text-sm text-muted-foreground">
      {selected.scope === 'all'
        ? t('recordPage.scopeLineAll', { orgName })
        : t('recordPage.scopeLine', { currentOrg: selectedName ?? '', orgName })}
    </p>
  );
}
