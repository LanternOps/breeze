import { useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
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
import { showToast } from '../Toast';
import { useFocusAfterAction } from './useFocusAfterAction';
import { useRecordHistory } from './useRecordHistory';
import type { RecordAction, RecordContext, RecordHeaderSlot, RecordHeaderSpec, RecordScopeLine } from './types';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';

export interface RecordHeaderProps<T> {
  kind: EntityKind;
  id: string;
  record: T;
  spec: RecordHeaderSpec<T>;
  breadcrumbs?: BreadcrumbItem[];
  can: RecordContext<T>['can'];
  /** Added around the breadcrumbs and the header. */
  className?: string;
  /** Off inside a pane that draws a frame of its own (the ticket). */
  framed?: boolean;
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

/** How it is drawn and where it stands; whether it is confirmed is `confirmsHere`. */
const isDestructive = <T,>(action: RecordAction<T>): boolean => (action.tone ?? action.confirm) === 'destructive';

/** Whether the shell asks before the action runs. */
const confirmsHere = <T,>(action: RecordAction<T>): boolean =>
  action.confirm !== undefined && action.confirm !== 'none' && action.confirmation !== 'own';

/** A link that is confirmed first is a button. */
const isPlainLink = <T,>(action: RecordAction<T>): boolean => action.href !== undefined && !confirmsHere(action);

function reasonFor<T>(action: RecordAction<T>, record: T): string | null {
  if (action.blockedReason) return action.blockedReason;
  const verdict = action.appliesTo(record);
  return verdict === true ? null : verdict.reason;
}

/**
 * A record's identity and what can be done with it: title, identity line,
 * status, whose it is, facts and banners; one filled primary action, and every
 * other action under More, the destructive ones last.
 */
export function RecordHeader<T>({ kind, id, record, spec, breadcrumbs, can, className, framed = true, testId }: RecordHeaderProps<T>): JSX.Element {
  const { t } = useTranslation('common');
  useRecordHistory();
  // As it was when the dialog opened: its words, should the action go meanwhile. Never what runs.
  const [asked, setAsked] = useState<RecordAction<T> | null>(null);
  const [running, setRunning] = useState(false);

  const actions = spec.actions.filter(
    (a) => a.surfaces.includes('record') && isPermitted(a, can) && (!a.visibleFor || a.visibleFor(record)),
  );
  // A destructive action is never the button in front.
  const primary = actions.find((a) => a.primary && !isDestructive(a));
  const others = actions.filter((a) => a !== primary);
  const plain = others.filter((a) => !isDestructive(a));
  const destructive = others.filter(isDestructive);

  const rootRef = useRef<HTMLDivElement>(null);
  const keepFocus = useFocusAfterAction(rootRef);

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
    if (action.busy || reasonFor(action, record) !== null) return;
    keepFocus();
    if (confirmsHere(action)) setAsked(action);
    else void run(action);
  };
  const confirming = asked && (actions.find((a) => a.id === asked.id) ?? asked);
  const confirmed = async ({ id: actionId, label }: RecordAction<T>) => {
    // The record can have changed under the open dialog.
    const now = actions.find((a) => a.id === actionId);
    if (now?.busy) {
      setAsked(null);
      return;
    }
    const reason = now && reasonFor(now, record);
    if (!now || reason) {
      setAsked(null);
      showToast({
        type: 'warning',
        message: reason
          ? t('recordPage.confirm.blocked', { action: label, reason })
          : t('recordPage.confirm.gone', { action: label, name: spec.title }),
      });
      return;
    }
    setRunning(true);
    await run(now);
    setRunning(false);
    setAsked(null);
  };

  const testIdOf = (action: RecordAction<T>) => action.testId ?? `${testId}-action-${action.id}`;
  const items: ActionMenuItem[] = [...plain, ...destructive].map((action) => {
    const reason = reasonFor(action, record);
    const danger = isDestructive(action);
    const isLink = isPlainLink(action);
    return {
      id: action.id,
      label: action.label,
      description: reason ?? undefined,
      hint: reason === null ? action.hint : undefined,
      disabled: reason !== null || action.busy === true,
      tone: danger ? 'destructive' : 'default',
      separatorBefore: action === destructive[0] && plain.length > 0,
      testId: testIdOf(action),
      href: isLink ? action.href : undefined,
      onSelect: isLink && !action.run ? undefined : () => start(action),
    };
  });

  const primaryReason = primary ? reasonFor(primary, record) : null;
  const scopeLine = useScopeLine(spec.scope);
  const scopeLineId = `${testId}-scope-line`;
  const reasonId = `${testId}-primary-reason`;
  const primaryDescribedBy =
    [primary?.describedByScopeLine && scopeLine !== null && scopeLineId, primaryReason !== null && reasonId].filter(Boolean).join(' ') || undefined;
  const words = typeof confirming?.confirmation === 'object' ? confirming.confirmation : null;
  const slot = (name: RecordHeaderSlot, byDefault: string) => spec.testIds?.[name] ?? `${testId}-${byDefault}`;
  const identity = spec.identity ?? [];
  const facts = spec.facts ?? [];

  // `Breadcrumbs` takes no test id for its links. Each render: another record may have other crumbs.
  const crumbTestId = spec.testIds?.breadcrumbLink;
  useLayoutEffect(() => {
    if (!crumbTestId) return;
    const links = rootRef.current?.querySelectorAll(':scope > nav a') ?? [];
    links.forEach((link, i) => {
      if (i === links.length - 1) link.setAttribute('data-testid', crumbTestId);
      else link.removeAttribute('data-testid');
    });
  });

  return (
    <div ref={rootRef} className={`flex flex-col gap-4 [&>nav]:mb-0 ${className ?? ''}`.trim()}>
      {breadcrumbs && <Breadcrumbs items={breadcrumbs} />}
      <header
        data-testid={slot('header', 'header')}
        // Side by side while the title keeps 20rem beside the actions in one line. Measured on the
        // header, not on the window: the sidebar and a docked panel take their part of that.
        className={`flex flex-wrap items-center justify-between gap-3${framed ? ' rounded-lg border bg-card p-6 shadow-xs max-md:p-4' : ''}`}
      >
        <div className="min-w-0 flex-[1_1_20rem]">
          <div className={`flex flex-wrap items-center gap-x-3 gap-y-1${spec.heading?.clamp ? ' flex-col max-md:items-start md:flex-row' : ''}`}>
            <Heading title={spec.title} heading={spec.heading} testId={slot('title', 'title')} />
            {spec.status && (
              <StatusPill role={spec.status.role} label={spec.status.label} className={spec.status.className} title={spec.status.title} testId={spec.status.testId ?? `${testId}-status`} />
            )}
            <ScopeOf kind={kind} id={id} scope={spec.scope} slot={slot} />
          </div>
        </div>
        {(spec.aside || actions.length > 0) && (
          <div data-testid={slot('actions', 'actions')} className="flex max-w-full flex-wrap items-center gap-2">
            {spec.aside}
            {primary && (
              <div className="flex flex-col gap-1">
                {isPlainLink(primary) && primaryReason === null ? (
                  <a
                    href={primary.href}
                    className={BUTTON}
                    aria-describedby={primaryDescribedBy}
                    data-testid={testIdOf(primary)}
                    onClick={(event) => {
                      if (primary.run) void start(primary);
                      claimSamePageHashClick(event);
                    }}
                  >
                    {primary.label}
                  </a>
                ) : (
                  <button
                    type="button"
                    className={BUTTON}
                    // Not `disabled`: the button keeps focus while its action runs.
                    aria-disabled={primaryReason !== null || primary.busy || undefined}
                    aria-busy={primary.busy || undefined}
                    aria-describedby={primaryDescribedBy}
                    onClick={() => start(primary)}
                    data-testid={testIdOf(primary)}
                  >
                    {primary.busy && <Loader2 aria-hidden="true" className="mr-2 inline h-4 w-4 animate-spin motion-reduce:animate-none" />}
                    {primary.label}
                  </button>
                )}
                {primaryReason !== null && (
                  <p id={reasonId} className="max-w-60 text-xs text-muted-foreground">
                    {primaryReason}
                  </p>
                )}
              </div>
            )}
            <ActionMenu label={t('recordPage.moreActions')} items={items} testId={slot('more', 'more')} />
          </div>
        )}
        {/* A row of its own: beside the actions these lines wrapped into a narrow column. */}
        {(identity.length > 0 || scopeLine !== null || facts.length > 0) && (
          <div className="min-w-0 basis-full space-y-1">
            {identity.length > 0 && (
              <p data-testid={slot('identity', 'identity')} className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
                {identity.map((entry) => (
                  <span key={entry.label} className="min-w-0 break-words">
                    {entry.label}: <span data-testid={entry.testId} className={entry.mono ? 'break-all font-mono' : undefined}>{entry.value}</span>
                  </span>
                ))}
              </p>
            )}
            {scopeLine !== null && (
              <ScopeLine id={scopeLineId} text={scopeLine} action={spec.scope.line?.action} testId={slot('scopeLine', 'scope-line')} />
            )}
            {facts.length > 0 && (
              <div data-testid={slot('facts', 'facts')} className="flex flex-wrap items-center gap-2 pt-1">
                {keyed(facts)}
              </div>
            )}
          </div>
        )}
      </header>
      <StatusChange id={id} label={spec.status?.label} />
      {spec.banners && spec.banners.length > 0 && (
        // A banner may draw nothing: its box then goes, and with the last box the whole block, gap included.
        <div data-testid={slot('banners', 'banners')} className="flex flex-col gap-3 [&:not(:has(>:not(:empty)))]:hidden">
          {spec.banners.map((banner, i) => (
            <div key={i} className="empty:hidden">{banner}</div>
          ))}
        </div>
      )}
      {confirming && (
        <ConfirmDialog
          open
          onClose={() => {
            if (!running) setAsked(null);
          }}
          onConfirm={() => void confirmed(confirming)}
          variant={confirming.confirm === 'warning' ? 'warning' : 'destructive'}
          title={words?.title ?? confirming.label}
          message={words?.message ?? t('recordPage.confirm.message', { name: spec.title })}
          confirmLabel={words?.confirmLabel ?? confirming.label}
          isLoading={running}
          confirmTestId={`${testId}-confirm`}
          dialogTestId={`${testId}-confirm-dialog`}
        />
      )}
    </div>
  );
}

/**
 * Reads out a status that changes while the record is open. Empty at first: the
 * first status is no change, and neither is the same one in another language.
 */
function StatusChange({ id, label }: { id: string; label: string | undefined }): JSX.Element {
  const { i18n } = useTranslation('common');
  const about = `${i18n?.language} ${id}`;
  const [seen, setSeen] = useState({ about, label, said: '' });
  if (seen.about !== about || seen.label !== label) setSeen({ about, label, said: seen.about === about ? (label ?? '') : '' });
  return (
    <span aria-live="polite" className="sr-only" data-status-change="">
      {seen.said}
    </span>
  );
}

/** The page's one `h1`. While `field` stands in its place it is there for assistive technology only. */
function Heading({ title, heading, testId }: { title: string; heading: RecordHeaderSpec<unknown>['heading']; testId: string }): JSX.Element {
  const { id, muted, clamp, compact, edit, field } = heading ?? {};
  const editing = field !== undefined && field !== null && field !== false;
  const tabIndex = id === undefined ? undefined : -1;
  if (editing) {
    return (
      <>
        <h1 id={id} tabIndex={tabIndex} className="sr-only">{title}</h1>
        {field}
      </>
    );
  }
  return (
    <>
      <h1
        id={id}
        tabIndex={tabIndex}
        data-testid={testId}
        title={clamp ? title : undefined}
        className={`min-w-0 ${clamp ? 'line-clamp-2 [overflow-wrap:anywhere] md:line-clamp-1' : 'break-words'} text-xl font-semibold tracking-tight focus:outline-none ${compact ? 'max-sm:text-base ' : ''}${muted ? 'text-muted-foreground' : ''}`.trim()}
      >
        {title}
      </h1>
      {edit}
    </>
  );
}

const keyed = (nodes: ReactNode[]): ReactNode[] => nodes.map((node, i) => <div key={i} className="contents">{node}</div>);

type Scope = RecordHeaderSpec<unknown>['scope'];
type SlotTestId = (name: RecordHeaderSlot, byDefault: string) => string;

const useOrgName = (orgId: string | null): string | undefined =>
  useOrgStore((s) => (orgId === null ? undefined : s.organizations.find((o) => o.id === orgId)?.name));

/** Whose record this is: its organization (and site), or the partner-wide badge. */
function ScopeOf({ kind, id, scope, slot }: { kind: EntityKind; id: string; scope: Scope; slot: SlotTestId }): JSX.Element | null {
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
      testId={slot('scopeBadge', 'scope-badge')}
      className="max-w-full [overflow-wrap:anywhere]"
    />
  );
  const wrapped = (children: ReactNode) => (
    <span data-testid={slot('scope', 'scope')} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      {children}
    </span>
  );
  if (scope.partnerWide || scope.orgId === null) return wrapped(badge);
  // An organization user cannot open the organization record (it refuses them): plain text for them.
  const linksToOrg = claims.status === 'resolved' && claims.claims.scope !== 'organization';
  return wrapped(
    <>
      {linksToOrg ? (
        <a
          href={entityHref('org', scope.orgId)}
          data-testid={slot('orgLink', 'org-link')}
          className="min-w-0 max-w-full rounded-full focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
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
    </>,
  );
}

/** Says so when the header's organization is not the record's, unless the page decides. Null: no line, also while that is loading or failed, or a name in the sentence is not known. */
function useScopeLine(scope: Scope): string | null {
  const { t } = useTranslation('common');
  const selected = useOrgScope();
  const storeName = useOrgName(scope.orgId);
  const selectedName = useOrgName(selected.status === 'resolved' ? selected.orgId : null);
  const { show, text } = scope.line ?? {};
  const elsewhere = selected.status === 'resolved' && selected.orgId !== scope.orgId;
  if (scope.partnerWide || scope.orgId === null || !(show ?? elsewhere)) return null;
  if (text !== undefined) return text;
  const orgName = scope.orgName || storeName;
  if (!orgName) return null;
  if (selected.status !== 'resolved' || selected.scope === 'all') return t('recordPage.scopeLineAll', { orgName });
  return selectedName ? t('recordPage.scopeLine', { currentOrg: selectedName, orgName }) : null;
}

interface ScopeLineProps {
  id: string;
  text: string;
  action: RecordScopeLine['action'];
  testId: string;
}

function ScopeLine({ id, text, action, testId }: ScopeLineProps): JSX.Element {
  return (
    <p data-testid={testId} className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
      <span id={id} className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
      {action && (
        <button
          type="button"
          data-testid={action.testId ?? `${testId}-action`}
          onClick={action.run}
          className="font-medium text-foreground underline decoration-muted-foreground/50 underline-offset-4 hover:decoration-foreground"
        >
          {action.label}
        </button>
      )}
    </p>
  );
}
