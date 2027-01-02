import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useOrgStore } from '../../stores/orgStore';
import { EntityLink } from '../shared/EntityLink';

/** The name behind an organization id, from the list the page header already holds; undefined when it is not in there. */
export function useOrgName(orgId: string | null | undefined): string | undefined {
  return useOrgStore((s) => (orgId ? s.organizations.find((org) => org.id === orgId)?.name : undefined));
}

/**
 * The organization of a row that carries only its id, as a link. `name` when
 * the row has one. An id without a name says so, never the id itself;
 * `hideUnknown` for a line where the organization is only added context.
 */
export function OrgNameLink({ orgId, name, hideUnknown = false }: { orgId: string; name?: string | null; hideUnknown?: boolean }) {
  const { t } = useTranslation('settings');
  const known = useOrgName(orgId);
  // Before the list is read, or when it cannot be, nothing is known about the name.
  const listRead = useOrgStore((s) => s.organizationsLoaded);
  const shown = name || known;
  if (shown) return <EntityLink kind="org" id={orgId} name={shown} tone="muted" />;
  if (hideUnknown) return null;
  return <span>{listRead ? t('aiAgentsPage.impact.helpdesk.unknownOrganization') : '—'}</span>;
}
