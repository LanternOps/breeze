import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { NewRecordOrg } from '../../hooks/useNewRecordOrg';
import { useOrgStore } from '../../stores/orgStore';
import ReadFailed from './ReadFailed';

interface FieldProps {
  org: NewRecordOrg;
  /** The id and test id of the select; `-unset` and `-failed` are added for its messages. */
  id: string;
  /** Why Save waits, shown while no organization is chosen; null when Save was not held. */
  unsetMessage: string | null;
  selectRef: RefObject<HTMLSelectElement | null>;
}

/** Which organization a new record belongs to, and that the header does not change it. */
export function NewRecordOrgField({ org, id, unsetMessage, selectRef }: FieldProps) {
  const { t } = useTranslation(['common', 'scripts']);
  const organizations = useOrgStore((s) => s.organizations);
  const loaded = useOrgStore((s) => s.organizationsLoaded);
  const error = useOrgStore((s) => s.error);
  const fetchOrganizations = useOrgStore((s) => s.fetchOrganizations);

  if (organizations.length === 0 && error) {
    return <ReadFailed message={t('common:layout.orgLoadFailed.title')} onRetry={fetchOrganizations} testId={`${id}-failed`} />;
  }
  const loading = organizations.length === 0 && !loaded;
  const unset = org.orgId === null ? unsetMessage : null;
  return (
    <div className="max-w-md space-y-1">
      <label htmlFor={id} className="block text-sm font-medium">{t('common:labels.organization')}</label>
      <select
        ref={selectRef}
        id={id}
        data-testid={id}
        value={org.orgId ?? ''}
        onChange={(e) => org.choose(e.target.value)}
        aria-busy={loading || undefined}
        aria-invalid={unset !== null || undefined}
        aria-describedby={unset !== null ? `${id}-unset` : undefined}
        className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
      >
        <option value="" disabled>{loading ? t('common:states.loading') : t('scripts:scriptsPage.library.chooseOrg')}</option>
        {organizations.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      </select>
      {unset !== null && <p id={`${id}-unset`} role="alert" className="text-sm text-destructive" data-testid={`${id}-unset`}>{unset}</p>}
      {org.elsewhere && (
        <p role="status" className="text-sm text-muted-foreground" data-testid="new-record-org-elsewhere">
          {t('common:newRecordOrg.elsewhere', { organization: org.name })}
        </p>
      )}
    </div>
  );
}

/** Save waits: a list the form offers could not be read for the organization of the record. */
export function NewRecordListsFailed({ org, onRetry }: { org: NewRecordOrg; onRetry: () => void }) {
  const { t } = useTranslation('common');
  return <ReadFailed message={t('newRecordOrg.listsFailed', { organization: org.name })} onRetry={onRetry} testId="new-record-lists-failed" />;
}
