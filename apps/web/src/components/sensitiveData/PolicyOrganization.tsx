import { useEffect, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useNewRecordOrg } from '@/hooks/useNewRecordOrg';
import { NewRecordOrgField } from '../shared/NewRecordOrgField';

interface PolicyOrganizationProps {
  /** Save was pressed without an organization. */
  held: boolean;
  selectRef: RefObject<HTMLSelectElement | null>;
  onChange: (orgId: string | null) => void;
}

/** The organization of a new policy, for someone who may not make one for all of them. Mounted with the form, so each form starts from the switcher. */
export function PolicyOrganization({ held, selectRef, onChange }: PolicyOrganizationProps) {
  const { t } = useTranslation('security');
  const org = useNewRecordOrg(false);
  useEffect(() => onChange(org.orgId), [org.orgId, onChange]);
  return <NewRecordOrgField org={org} id="sensitive-policy-org" unsetMessage={held ? t('sensitiveDataPoliciesTab.form.chooseOrganization') : null} selectRef={selectRef} />;
}
