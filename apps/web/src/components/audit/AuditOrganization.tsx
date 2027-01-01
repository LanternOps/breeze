import { useTranslation } from 'react-i18next';
import { useOpensRecords } from '../../hooks/useOpensRecords';
import { useOrgStore } from '../../stores/orgStore';
import { EntityLink } from '../shared/EntityLink';
import { MissingValue } from '../shared/states/MissingValue';

/**
 * Whose an entry of the audit trail is. `orgId` is null on an entry of the whole
 * partner or of the platform itself, which `scope` tells apart; without it, as from
 * an older server, it reads as the partner's. An absent `orgId`: the answer does not say. The name is the one the
 * header has read. One that is not among them (deleted, or never listed) is
 * unknown here, and so is every one when the list could not be read.
 */
export function AuditOrganization({ orgId, scope }: { orgId: string | null | undefined; scope?: 'partner' | 'platform' }) {
  const { t } = useTranslation('common');
  const opens = useOpensRecords();
  const name = useOrgStore((s) => s.organizations.find((org) => org.id === orgId)?.name);
  const listRead = useOrgStore((s) => s.organizationsLoaded || s.organizationsFailure !== null);

  if (orgId === undefined) return <MissingValue reason="notReported" />;
  if (orgId === null) return <span className="text-muted-foreground">{scope === 'platform' ? t('shared.scope.platform') : t('shared.scope.partnerWide')}</span>;
  // The title gives the whole name where the cell cuts it off.
  if (name) return <span title={name}><EntityLink kind="org" id={opens.org ? orgId : ''} name={name} tone="muted" /></span>;
  // While the list is still being read nothing is said.
  return listRead ? <MissingValue reason="unknown" /> : null;
}
