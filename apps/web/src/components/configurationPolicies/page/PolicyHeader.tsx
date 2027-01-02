import type { ReactNode } from 'react';
import { Eye, Pencil } from 'lucide-react';
import { i18n } from '@/lib/i18n';
import type { BreadcrumbItem } from '../../layout/Breadcrumbs';
import type { StatusPillRole } from '../../billing/shared/statusPillRoles';
import type { RecordAction, RecordHeaderSpec } from '../../shared/record';
import type { ReadOnlyReason } from './viewerAccess';

export type PolicyStatus = 'active' | 'inactive' | 'archived';

/** What the header's actions are given: they need no more of the policy than its id. */
export type PolicyRef = { id: string };

export type PolicyHeaderOptions = {
  name: string;
  description?: string | null;
  status: PolicyStatus;
  /** null = MSP-managed. */
  orgId: string | null;
  /** The owning organization's name, for an org-managed policy. */
  orgName?: string | null;
  parentPolicy: { id: string; name: string; orgId: string | null } | null;
  childPolicies: { id: string; name: string }[];
  /** Whether the caller can open the parent's page (plan D4, canOpenPolicy). */
  canOpenParent: boolean;
  readOnly: boolean;
  readOnlyReason: ReadOnlyReason | null;
  /** Opens the details form. Omitted for a read-only viewer: no control is rendered. */
  onEditDetails?: () => void;
  /** Activate, Deactivate, Archive and Restore (`usePolicyStateActions`). */
  stateActions?: RecordAction<PolicyRef>[];
  /** Why the last state change was refused. */
  stateError?: string | null;
  /**
   * Say that Managed by and Based on were fixed at the first save (W03d C1),
   * with Copy beside it when `onCopy` is set: a copy is how to change either
   * (plan D17).
   */
  showFixedNote?: boolean;
  /**
   * Opens Copy (#12309). Offered to read-only viewers too: an organization
   * admin can copy an MSP-managed policy into its own organization. Omitted =
   * no Copy control.
   */
  onCopy?: () => void;
  /** Opens the question before Delete. Omitted for a read-only viewer: no control is rendered. */
  onDelete?: () => void;
};

export const POLICIES_HREF = '/configuration-policies';

const STATUS_ROLE: Record<PolicyStatus, StatusPillRole> = {
  active: 'success',
  inactive: 'warning',
  archived: 'neutral',
};

const statusLabel = (status: PolicyStatus) =>
  status === 'archived'
    ? i18n.t('policies:configurationPolicies.configPolicyDetailPage.archived')
    : i18n.t(/* i18n-dynamic */ `common:states.${status}`);

export const policyBreadcrumbs = (name: string): BreadcrumbItem[] => [
  { label: i18n.t('policies:configurationPolicies.configPolicyDetailPage.configurationPolicies'), href: POLICIES_HREF },
  { label: name || i18n.t('policies:configurationPolicies.configPolicyDetailPage.policy') },
];

/**
 * What the policy page's header says (spec "Policy page"): name, description,
 * the state pill, and the facts the Overview tab used to hold — Based on,
 * Parent of, and Managed by (org-managed only). A read-only viewer sees why
 * before clicking anything.
 */
export function policyHeader({
  name,
  description,
  status,
  orgId,
  orgName,
  parentPolicy,
  childPolicies,
  canOpenParent,
  readOnly,
  readOnlyReason,
  onEditDetails,
  stateActions = [],
  stateError,
  showFixedNote = false,
  onCopy,
  onDelete,
}: PolicyHeaderOptions): RecordHeaderSpec<PolicyRef> {
  const lineage = parentPolicy !== null || childPolicies.length > 0 || Boolean(orgId && orgName);
  const fixedNote = showFixedNote && !readOnly;
  // One node: a description that comes or goes leaves an open "Parent of" list open.
  const facts =
    description || lineage || fixedNote
      ? [
          <>
            {description && <p className="basis-full [overflow-wrap:anywhere] text-sm text-muted-foreground">{description}</p>}
            {lineage && <PolicyLineage {...{ parentPolicy, childPolicies, canOpenParent }} managedBy={orgId ? orgName : null} />}
            {fixedNote && <FixedNote onCopy={onCopy} />}
          </>,
        ]
      : [];

  const banners: ReactNode[] = [];
  if (readOnly) banners.push(<ReadOnlyNote reason={readOnlyReason} />);
  // It stays after the toast has gone, so a refused Activate (the arming gate) is still readable.
  if (stateError) {
    banners.push(
      <p role="alert" data-testid="config-policy-state-error" className="text-sm text-destructive">
        {stateError}
      </p>,
    );
  }

  return {
    title: name,
    heading: { edit: onEditDetails && !readOnly ? <EditDetails onClick={onEditDetails} /> : undefined },
    status: { label: statusLabel(status), role: STATUS_ROLE[status], testId: 'config-policy-status-pill' },
    scope: { orgId, orgName: orgName ?? undefined, partnerWide: orgId === null },
    facts,
    banners,
    actions: [
      ...(onCopy
        ? [{
            id: 'copy',
            label: i18n.t('policies:configurationPolicies.copyPolicy.action'),
            appliesTo: () => true as const,
            run: async () => onCopy(),
            surfaces: ['record' as const],
            testId: 'config-policy-copy',
          }]
        : []),
      ...stateActions,
      ...(onDelete && !readOnly
        ? [{
            id: 'delete',
            label: i18n.t('policies:configurationPolicies.configurationPoliciesPage.deletePolicy'),
            appliesTo: () => true as const,
            confirm: 'destructive' as const,
            confirmation: 'own' as const,
            run: async () => onDelete(),
            surfaces: ['record' as const],
            testId: 'config-policy-delete',
          }]
        : []),
    ],
    // A read-only viewer has no state action, only Copy.
    testIds: stateActions.length > 0 ? { actions: 'config-policy-state-actions' } : undefined,
  };
}

function EditDetails({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid="config-policy-edit-details"
      className="inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-sm font-medium transition hover:bg-muted"
    >
      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
      {i18n.t('policies:configurationPolicies.policyHeader.editDetails')}
    </button>
  );
}

type PolicyLineageProps = Pick<PolicyHeaderOptions, 'parentPolicy' | 'childPolicies' | 'canOpenParent'> & {
  managedBy?: string | null;
};

function PolicyLineage({ parentPolicy, childPolicies, canOpenParent, managedBy }: PolicyLineageProps) {
  return (
    <div className="flex basis-full flex-wrap items-start gap-x-4 gap-y-1 text-sm text-muted-foreground">
      {parentPolicy && (
        <p data-testid="config-policy-based-on">
          {i18n.t('policies:configurationPolicies.configPolicyDetailPage.inheritingFrom')}{' '}
          {canOpenParent ? (
            <a
              href={`${POLICIES_HREF}/${parentPolicy.id}`}
              className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
            >
              {parentPolicy.name}
            </a>
          ) : (
            <>
              <span className="font-medium text-foreground">{parentPolicy.name}</span>{' '}
              <span className="text-xs">
                ({i18n.t('policies:configurationPolicies.configPolicyDetailPage.managedByYourMsp')})
              </span>
            </>
          )}
        </p>
      )}
      {childPolicies.length > 0 && (
        <details data-testid="config-policy-parent-of" className="group">
          <summary className="cursor-pointer select-none underline-offset-2 hover:underline">
            {i18n.t('policies:configurationPolicies.configPolicyDetailPage.inheritedByPolicies', {
              count: childPolicies.length,
            })}
          </summary>
          <ul className="mt-1 space-y-0.5 pl-4">
            {childPolicies.map((child) => (
              <li key={child.id}>
                <a
                  href={`${POLICIES_HREF}/${child.id}`}
                  className="text-primary underline underline-offset-2 hover:text-primary/80"
                >
                  {child.name}
                </a>
              </li>
            ))}
          </ul>
        </details>
      )}
      {managedBy && (
        <p data-testid="config-policy-managed-by">
          {i18n.t('policies:configurationPolicies.policyHeader.managedByOrganization', { organization: managedBy })}
        </p>
      )}
    </div>
  );
}

function FixedNote({ onCopy }: { onCopy?: () => void }) {
  return (
    <p data-testid="config-policy-owner-fixed" className="basis-full text-xs text-muted-foreground">
      {i18n.t('policies:configurationPolicies.policyCreate.fixedNote')}
      {onCopy && (
        <>
          {' '}
          <button
            type="button"
            onClick={onCopy}
            className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
          >
            {i18n.t('policies:configurationPolicies.copyPolicy.changeWithCopy')}
          </button>
        </>
      )}
    </p>
  );
}

function ReadOnlyNote({ reason }: { reason: ReadOnlyReason | null }) {
  return (
    <p
      id="config-policy-read-only"
      data-testid="config-policy-read-only"
      role="note"
      className="flex w-fit items-start gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm text-foreground"
    >
      <Eye className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      {i18n.t(/* i18n-dynamic */ `policies:configurationPolicies.policyHeader.readOnly.${reason ?? 'unexplained'}.message`)}
    </p>
  );
}
