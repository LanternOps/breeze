import { useTranslation } from 'react-i18next';
import { useOrgStore } from '../../../stores/orgStore';

/** Organizations by name, once each; one that this person's list does not hold is counted, not named. */
export default function OrgNameList({ orgIds, linked = false }: {
  orgIds: readonly string[];
  /** Link each name to the AI settings of that organization. */
  linked?: boolean;
}) {
  const { t } = useTranslation('settings');
  const { organizations } = useOrgStore();
  const ids = new Set(orgIds);
  const named = organizations.filter((org) => ids.has(org.id)).sort((a, b) => a.name.localeCompare(b.name));
  const unnamed = ids.size - named.length;
  return (
    <ul className="max-h-40 list-disc space-y-0.5 overflow-y-auto pl-5 text-xs">
      {named.map((org) => (
        <li key={org.id}>
          {linked ? <a href={`/settings/organizations/${org.id}#ai`} className="text-primary hover:underline">{org.name}</a> : org.name}
        </li>
      ))}
      {unnamed > 0 && <li className="text-muted-foreground">{t('aiModels.defaults.orgsNotListed', { count: unnamed })}</li>}
    </ul>
  );
}
