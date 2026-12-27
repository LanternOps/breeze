import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { NewRecordOrg } from '../../../hooks/useNewRecordOrg';
import { NewRecordOrgField } from '../../shared/NewRecordOrgField';

export type FlowOwner = 'organization' | 'partner';

interface Props {
  /** Null until the person chooses: nothing here is ever for all organizations by itself. */
  owner: FlowOwner | null;
  onOwnerChange: (owner: FlowOwner) => void;
  /** The person may make a flow for all organizations. */
  canOwnPartnerWide: boolean;
  org: NewRecordOrg;
  /** Save was held because no owner or no organization is chosen. */
  unsetHeld: boolean;
  ownerRef: RefObject<HTMLInputElement | null>;
  orgRef: RefObject<HTMLSelectElement | null>;
  disabled: boolean;
}

/** Who owns a new flow: one organization or all of them. Only a create decides it. */
export function FlowOwnerSection({ owner, onOwnerChange, canOwnPartnerWide, org, unsetHeld, ownerRef, orgRef, disabled }: Props) {
  const { t } = useTranslation('flows');
  const ownerUnset = owner === null && unsetHeld;

  return (
    <fieldset className="space-y-2 rounded-md border p-4" data-testid="flow-editor-owner" disabled={disabled}>
      <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">{t('flowEditor.owner.title')}</legend>
      {canOwnPartnerWide && (
        <>
          <label className="flex items-center gap-2 text-sm">
            <input
              ref={ownerRef}
              type="radio"
              name="flow-owner"
              checked={owner === 'organization'}
              onChange={() => onOwnerChange('organization')}
              aria-describedby={ownerUnset ? 'flow-editor-owner-unset' : undefined}
              data-testid="flow-editor-owner-org"
            />
            {org.asks ? t('flowEditor.owner.oneOrganization') : t('flowEditor.owner.organization')}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" name="flow-owner" checked={owner === 'partner'} onChange={() => onOwnerChange('partner')} data-testid="flow-editor-owner-partner" />
            {t('flowEditor.owner.partner')}
          </label>
          {ownerUnset && (
            <p id="flow-editor-owner-unset" role="alert" className="text-sm text-destructive" data-testid="flow-editor-owner-unset">
              {t('flowEditor.owner.unset')}
            </p>
          )}
        </>
      )}
      {org.asks && owner === 'organization' && (
        <NewRecordOrgField org={org} id="flow-editor-org" unsetMessage={unsetHeld ? t('flowEditor.orgUnset') : null} selectRef={orgRef} />
      )}
    </fieldset>
  );
}
