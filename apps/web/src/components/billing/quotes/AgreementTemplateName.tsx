import { EntityLink } from '../../shared/EntityLink';
import { usePermissions } from '../../../lib/permissions';

/** The agreement of a quote: a link to its template for a reader of agreements, else its name. */
export function AgreementTemplateName({ name, templateId }: { name: string; templateId?: string }) {
  const { can } = usePermissions();
  if (!templateId || !can('agreements', 'read')) return <>{name}</>;
  return <EntityLink kind="agreementTemplate" id={templateId} name={name} />;
}
