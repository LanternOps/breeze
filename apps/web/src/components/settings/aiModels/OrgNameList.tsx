import { useTranslation } from 'react-i18next';

/** Organizations in the order given, then how many more there are that are not named here. */
export default function OrgNameList({ orgs, more, linked = false }: {
  orgs: ReadonlyArray<{ id: string; name: string }>;
  more: number;
  /** Link each name to the AI settings of that organization. */
  linked?: boolean;
}) {
  const { t } = useTranslation('settings');
  return (
    <ul className="max-h-40 list-disc space-y-0.5 overflow-y-auto pl-5 text-xs">
      {orgs.map((org) => (
        <li key={org.id}>
          {linked ? <a href={`/settings/organizations/${org.id}#ai`} className="text-primary hover:underline">{org.name}</a> : org.name}
        </li>
      ))}
      {more > 0 && <li className="text-muted-foreground">{t('aiModels.defaults.orgsMore', { count: more })}</li>}
    </ul>
  );
}
