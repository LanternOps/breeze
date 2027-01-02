import { useTranslation } from 'react-i18next';
import { useOrgScope } from '../../hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import { MissingValue } from './states';

/**
 * Whose record a question is about, as the last line of a `ConfirmDialog`'s message. Null is a record
 * of every organization. With one organization in view the header says it already.
 */
export function QuestionOrganization({ orgId }: { orgId: string | null | undefined }) {
  const { t } = useTranslation('common');
  const showsAll = useOrgScope().scope === 'all';
  const listed = useOrgStore((s) => s.organizations.find((org) => org.id === orgId)?.name);
  if (!showsAll) return null;
  const name = orgId === null ? t('common:layout.org.allOrganizations') : listed;
  return (
    <span className="mt-2 block" data-testid="question-organization">
      {t('common:labels.organization')}: {name ? <span className="font-medium text-foreground">{name}</span> : <MissingValue reason="unknown" />}
    </span>
  );
}
