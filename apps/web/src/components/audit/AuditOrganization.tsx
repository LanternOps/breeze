import { useTranslation } from 'react-i18next';
import { useOpensRecords } from '../../hooks/useOpensRecords';
import { useOrgStore } from '../../stores/orgStore';
import { EntityLink } from '../shared/EntityLink';
import { MissingValue } from '../shared/states/MissingValue';

/**
 * Whose an entry of the audit trail is. `orgId` is null on an entry of the whole
 * partner, and absent when the answer does not say. The name is the one the
 * header has read; an organization that is not among them was deleted.
 */
export function AuditOrganization({ orgId }: { orgId: string | null | undefined }) {
  const { t } = useTranslation('common');
  const opens = useOpensRecords();
  const name = useOrgStore((s) => s.organizations.find((org) => org.id === orgId)?.name);
  const listRead = useOrgStore((s) => s.organizationsLoaded || s.organizationsFailure !== null);

  if (orgId === undefined) return <MissingValue reason="notReported" />;
  if (orgId === null) return <span className="text-muted-foreground">{t('shared.scope.partnerWide')}</span>;
  if (name) return <EntityLink kind="org" id={opens.org ? orgId : ''} name={name} tone="muted" />;
  // Until the list is read nothing is known, so nothing is said.
  return listRead ? <MissingValue reason="unknown" /> : null;
}
