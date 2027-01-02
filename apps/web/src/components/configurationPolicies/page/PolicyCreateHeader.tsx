import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Info, Lock, Play } from 'lucide-react';
import { i18n } from '@/lib/i18n';
import StartFrom, { eligibleParentsUrl } from '../ConfigPolicyCreatePage';
import { OrgChoice, type OrgChoiceOption } from '../../shared/OrgChoice';
import { PageHeader } from '../../shared/PageHeader';
import { useOrgStore } from '../../../stores/orgStore';
import { offersMspOwner, offersOrgChoice } from './policyOwner';
import type { PolicyDraftApi } from './usePolicyDraft';

type PolicyCreateHeaderProps = {
  draft: PolicyDraftApi;
  /** The organizations the caller can access (org switcher's list). */
  organizations: OrgChoiceOption[];
  /** Opens the Applies-to decision (Activate, or Don't apply yet). */
  onActivate: () => void;
};

const MSP_VALUE = '__msp__';

const LOCKED_ID = 'config-policy-draft-locked';

/**
 * Why the fields are locked, with a Retry while no save looks for the policy;
 * then, once, that there is none. The region stays, so that its text is announced.
 */
function DraftLockedLine({ draft, focusFields }: { draft: PolicyDraftApi; focusFields: () => void }) {
  const { unsure, check, checkResult } = draft;
  const checking = check?.state === 'checking';
  const [failed, setFailed] = useState(false);
  const pressed = useRef(false);
  useEffect(() => {
    // Retry goes with the lock: the keyboard goes on at the fields.
    if (!unsure && pressed.current && (document.activeElement === document.body || !document.activeElement)) focusFields();
    if (!unsure) {
      pressed.current = false;
      setFailed(false);
    }
  }, [unsure, focusFields]);
  const text = !unsure
    ? checkResult
    : [
        i18n.t('policies:configurationPolicies.lostAnswer.draftLocked'),
        checking
          ? i18n.t('policies:configurationPolicies.lostAnswer.policyChecking')
          : failed && i18n.t('policies:configurationPolicies.lostAnswer.policyCheckFailed'),
      ]
        .filter(Boolean)
        .join(' ');
  return (
    <div className={text ? 'flex max-w-2xl flex-wrap items-center gap-x-3 gap-y-2' : 'sr-only'}>
      <p id={LOCKED_ID} role="status" data-testid="config-policy-draft-locked" className="min-w-0 flex-1 text-sm text-muted-foreground">
        {text}
      </p>
      {check && (
        <button
          type="button"
          onClick={
            checking
              ? undefined
              : () => {
                  pressed.current = true;
                  setFailed(true);
                  check.retry();
                }
          }
          aria-disabled={checking || undefined}
          data-testid="config-policy-draft-locked-retry"
          className="rounded-md border bg-background px-3 py-1.5 text-sm font-medium transition hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          {i18n.t('common:actions.retry')}
        </button>
      )}
    </div>
  );
}

/**
 * The header of `/configuration-policies/new` (plan W03d C1/C2). Name and
 * description, Start from, and the Managed-by line with its default. Nothing
 * here writes: the policy is created, inactive, by the first feature Save,
 * Activate or Don't apply yet. Managed by and Based on are fixed at that
 * first save, and the page says so before it.
 */
export default function PolicyCreateHeader({ draft, organizations, onActivate }: PolicyCreateHeaderProps) {
  useTranslation(['policies', 'common']);
  const { kind, draft: d, nameError, ownerError } = draft;
  const organizationsReading = useOrgStore((s) => !s.organizationsLoaded && !s.organizationsFailure);
  const mspOffered = offersMspOwner(kind);
  const orgChoice = offersOrgChoice(kind);
  const ownerOrgId = d.owner.kind === 'org' ? d.owner.orgId : null;
  const ownerOrgName = ownerOrgId ? (organizations.find((o) => o.id === ownerOrgId)?.name ?? null) : null;
  const nameRef = useRef<HTMLInputElement>(null);
  const ownerValue = d.owner.kind === 'msp' ? MSP_VALUE : (ownerOrgId ?? '');

  return (
    <div className="min-w-0 flex-1 space-y-4" data-testid="config-policy-create-header">
      <PageHeader
        testId="config-policy-create-page-header"
        title={i18n.t('policies:configurationPolicies.policyCreate.title')}
        badge={
          <span className="inline-flex items-center rounded-full border border-warning/30 bg-warning/15 px-2.5 py-1 text-xs font-medium text-warning">
            {i18n.t('common:states.inactive')}
          </span>
        }
        description={i18n.t('policies:configurationPolicies.policyCreate.startsInactive')}
        actions={<button
          type="button"
          data-testid="config-policy-activate"
          onClick={onActivate}
          disabled={draft.creating}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-primary/40 bg-primary px-3 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
        >
          <Play className="h-3.5 w-3.5" aria-hidden="true" />
          {i18n.t('policies:configurationPolicies.policyStateActions.activateAction')}
        </button>}
      />

      <DraftLockedLine draft={draft} focusFields={() => nameRef.current?.focus()} />
      <fieldset disabled={draft.unsure} aria-describedby={draft.unsure ? LOCKED_ID : undefined} className="grid min-w-0 max-w-2xl gap-4">
        <div>
          <label htmlFor="config-policy-create-name" className="text-sm font-medium">
            {i18n.t('common:labels.name')}
          </label>
          <input
            ref={nameRef}
            id="config-policy-create-name"
            data-testid="config-policy-create-name"
            value={d.name}
            maxLength={255}
            onChange={(e) => draft.setName(e.target.value)}
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? 'config-policy-create-name-error' : undefined}
            placeholder={i18n.t('policies:configurationPolicies.policyCreate.namePlaceholder')}
            className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
          {nameError && (
            <p id="config-policy-create-name-error" data-testid="config-policy-create-name-error" className="mt-1 text-xs text-destructive">
              {nameError}
            </p>
          )}
        </div>
        <div>
          <label htmlFor="config-policy-create-description" className="text-sm font-medium">
            {i18n.t('common:labels.description')}
          </label>
          <textarea
            id="config-policy-create-description"
            data-testid="config-policy-create-description"
            value={d.description}
            onChange={(e) => draft.setDescription(e.target.value)}
            placeholder={i18n.t('policies:configurationPolicies.policyCreate.descriptionPlaceholder')}
            className="mt-1 h-16 w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>

        <div className="space-y-1" data-testid="config-policy-managed-by-line">
          {orgChoice ? (
            <div className="sm:w-80">
              <OrgChoice
                id="config-policy-managed-by-select"
                label={i18n.t('policies:configurationPolicies.policyCreate.managedByLabel')}
                labelClassName="text-sm font-medium"
                options={organizations}
                first={mspOffered ? { id: MSP_VALUE, name: i18n.t('policies:configurationPolicies.policyCreate.managedByMspOption') } : undefined}
                unchosen={i18n.t('policies:configurationPolicies.policyCreate.chooseOrganizationOption')}
                value={ownerValue}
                chosenName={organizationsReading ? i18n.t('common:states.loading') : undefined}
                busy={organizationsReading}
                onChange={(id) => draft.setOwner(id === MSP_VALUE ? { kind: 'msp' } : { kind: 'org', orgId: id || null })}
                invalid={Boolean(ownerError)}
                describedBy={ownerError ? 'config-policy-owner-error' : undefined}
              />
            </div>
          ) : (
            <p className="text-sm" data-testid="config-policy-managed-by-fixed">
              {ownerOrgName
                ? i18n.t('policies:configurationPolicies.policyCreate.managedByOrganization', { organization: ownerOrgName })
                : i18n.t('policies:configurationPolicies.policyCreate.managedByOwnOrgFallback')}
            </p>
          )}
          {ownerError && (
            <p id="config-policy-owner-error" data-testid="config-policy-owner-error" role="alert" className="text-xs text-destructive">
              {ownerError}
            </p>
          )}
          {d.owner.kind === 'msp' ? (
            <p data-testid="config-policy-owner-trade" className="flex items-start gap-1.5 text-xs text-muted-foreground">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {i18n.t('policies:configurationPolicies.policyCreate.mspTrade')}
            </p>
          ) : (
            orgChoice && (
              <p className="text-xs text-muted-foreground" data-testid="config-policy-owner-org-hint">
                {i18n.t('policies:configurationPolicies.policyCreate.orgManagedHint')}
              </p>
            )
          )}
        </div>

        <StartFrom eligibleUrl={eligibleParentsUrl(d.owner)} parent={d.parent} onChange={draft.setParent} />

        <p data-testid="config-policy-fixed-at-first-save" className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {i18n.t('policies:configurationPolicies.policyCreate.fixedAtFirstSave')}
        </p>
      </fieldset>
    </div>
  );
}
