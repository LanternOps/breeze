import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ListFetchError } from '@/lib/fetchAllPages';
import { Dialog } from '../shared/Dialog';
import { EntityLink } from '../shared/EntityLink';
import '../../lib/i18n';
import ListLoadNotice from './ListLoadNotice';
import { useListLoad, type ListLoadResult } from './useListLoad';

type AttachedPolicy = { id: string; configPolicyId: string; policyName: string };

/** The configuration policies behind the count "Deployed to" of one monitor. */
export default function MonitorPoliciesDialog({ monitor, onClose }: {
  monitor: { id: string; name: string; attachmentCount?: number };
  onClose: () => void;
}) {
  const { t } = useTranslation(['monitoring', 'common']);
  const load = useCallback(async (): Promise<ListLoadResult<AttachedPolicy>> => {
    const response = await fetchWithAuth(`/monitor-definitions/${monitor.id}`);
    if (!response.ok) throw new ListFetchError(response.status, `Monitor read failed (status ${response.status})`);
    const attachments = (await response.json())?.data?.attachments;
    if (!Array.isArray(attachments)) throw new Error('monitor response has no attachments');
    return { data: attachments, truncated: false };
  }, [monitor.id]);
  const policies = useListLoad(load);
  // The count can be higher: it is as old as the list, and the answer names only what this person may open.
  const hidden = policies.status === 'success' ? (monitor.attachmentCount ?? 0) - policies.data.length : 0;
  const title = t('monitoring:list.policiesTitle', { name: monitor.name });

  return (
    <Dialog open onClose={onClose} title={title} labelledBy="monitor-policies-title" className="p-6">
      <div className="space-y-4" data-testid="monitor-policies-dialog">
        <h2 id="monitor-policies-title" className="text-base font-semibold">{title}</h2>
        {policies.status === 'loading' && <p role="status" className="text-sm text-muted-foreground">{t('common:states.loading')}</p>}
        <ListLoadNotice list={policies} failedText={t('monitoring:editor.errors.attachments')} testId="monitor-policies" />
        {policies.data.length > 0 && (
          <ul className="max-h-80 space-y-1 overflow-y-auto text-sm">
            {policies.data.map((policy) => (
              <li key={policy.id}><EntityLink kind="policy" id={policy.configPolicyId} name={policy.policyName} hash="monitors" /></li>
            ))}
          </ul>
        )}
        {hidden > 0 && <p className="text-sm text-muted-foreground">{t('monitoring:list.policiesHidden', { total: hidden })}</p>}
        <div className="flex justify-end">
          <button type="button" onClick={onClose} className="h-9 rounded-md border px-4 text-sm font-medium hover:bg-muted">
            {t('common:actions.close')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
