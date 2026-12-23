import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useOrgStore } from '../../../stores/orgStore';
import ReadFailed from '../../shared/ReadFailed';

export type FlowOwner = 'organization' | 'partner';

interface Props {
  owner: FlowOwner;
  onOwnerChange: (owner: FlowOwner) => void;
  /** The person may make a flow for all organizations. */
  canOwnPartnerWide: boolean;
  /** No organization is in view, so the one that owns the flow is chosen here. */
  asksOrg: boolean;
  /** The chosen organization, '' until one is. */
  orgId: string;
  onOrgChange: (orgId: string) => void;
  /** Save was held because none is chosen. */
  orgUnsetHeld: boolean;
  orgRef: RefObject<HTMLSelectElement | null>;
  disabled: boolean;
}

/** Who owns a new flow: one organization or all of them. Only a create decides it. */
export function FlowOwnerSection({
  owner, onOwnerChange, canOwnPartnerWide, asksOrg, orgId, onOrgChange, orgUnsetHeld, orgRef, disabled,
}: Props) {
  const { t } = useTranslation(['flows', 'common', 'scripts']);
  const organizations = useOrgStore((s) => s.organizations);
  const orgError = useOrgStore((s) => s.error);
  const fetchOrganizations = useOrgStore((s) => s.fetchOrganizations);

  return (
    <fieldset className="space-y-2 rounded-md border p-4" data-testid="flow-editor-owner" disabled={disabled}>
      <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">{t('flowEditor.owner.title')}</legend>
      {canOwnPartnerWide && (
        <>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" name="flow-owner" checked={owner === 'organization'} onChange={() => onOwnerChange('organization')} data-testid="flow-editor-owner-org" />
            {asksOrg ? t('flowEditor.owner.oneOrganization') : t('flowEditor.owner.organization')}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" name="flow-owner" checked={owner === 'partner'} onChange={() => onOwnerChange('partner')} data-testid="flow-editor-owner-partner" />
            {t('flowEditor.owner.partner')}
          </label>
        </>
      )}
      {asksOrg && owner === 'organization' && (
        organizations.length === 0 && orgError ? (
          <ReadFailed
            message={t('common:layout.orgLoadFailed.title')}
            onRetry={fetchOrganizations}
            testId="flow-editor-org-failed"
          />
        ) : (
          <div className="max-w-md space-y-1">
            <label htmlFor="flow-editor-org" className="block text-sm font-medium">{t('common:labels.organization')}</label>
            <select
              ref={orgRef}
              id="flow-editor-org"
              data-testid="flow-editor-org"
              value={orgId}
              onChange={(e) => onOrgChange(e.target.value)}
              aria-invalid={orgUnsetHeld || undefined}
              aria-describedby={orgUnsetHeld ? 'flow-editor-org-unset' : undefined}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
            >
              <option value="" disabled>{t('scripts:scriptsPage.library.chooseOrg')}</option>
              {organizations.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
            </select>
            {orgUnsetHeld && (
              <p id="flow-editor-org-unset" role="alert" className="text-sm text-destructive" data-testid="flow-editor-org-unset">
                {t('flowEditor.orgUnset')}
              </p>
            )}
          </div>
        )
      )}
    </fieldset>
  );
}
