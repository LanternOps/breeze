import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { ErrorState } from '../shared/states/ErrorState';
import { StateRegion } from '../shared/states/StateRegion';

export type DeleteExpiredScope = 'organization' | 'all';

interface Preview {
  total: number;
  expiredBefore: string;
  organizations: { orgId: string; name: string; count: number }[];
}

/** What a request counts or deletes. "All" is only ever what it says, never an organization that is missing. */
export type DeleteExpiredTarget = { scope: 'organization'; orgId: string } | { scope: 'all' };

/**
 * The request for one scope. "All" must opt out of the selected organization
 * that `fetchWithAuth` otherwise adds to every address.
 */
export function deleteExpiredRequest(
  method: 'GET' | 'POST',
  target: DeleteExpiredTarget & { expiredBefore?: string },
): Promise<Response> {
  const params = new URLSearchParams();
  if (target.scope === 'organization') {
    if (!target.orgId) throw new Error('No organization to delete expired keys of');
    params.set('orgId', target.orgId);
  }
  if (target.expiredBefore) params.set('expiredBefore', target.expiredBefore);
  const query = params.toString();
  return fetchWithAuth(`/enrollment-keys/purge-expired${query ? `?${query}` : ''}`, {
    method,
    ...(target.scope === 'all' ? { skipOrgIdInjection: true } : {}),
    ...(method === 'POST' ? { body: JSON.stringify({}) } : {}),
  });
}

interface Props {
  onClose: () => void;
  /** Deletes what the dialog named: that scope, up to the moment it counted at. */
  onConfirm: (target: DeleteExpiredTarget & { expiredBefore: string }) => void;
  /** The organization in view, or null while all of them are. */
  organization: { id: string; name: string } | null;
  /** Whether the caller reaches more than one organization. */
  canChooseAll: boolean;
  isLoading: boolean;
}

/** Mounted while it is open, so that each opening asks and counts anew. */
export default function DeleteExpiredKeysDialog({ onClose, onConfirm, organization, canChooseAll, isLoading }: Props) {
  const { t } = useTranslation('settings');
  const [scope, setScope] = useState<DeleteExpiredScope | null>(organization ? 'organization' : null);
  const [read, setRead] = useState<{ target: DeleteExpiredTarget | null; preview: Preview | null } | null>(null);
  const latest = useRef(0);
  const orgId = organization?.id;
  // Null: the scope is one organization and there is none. Drawn as an error.
  const target = useMemo<DeleteExpiredTarget | null>(() => {
    if (scope === 'all') return { scope };
    return scope === 'organization' && orgId ? { scope, orgId } : null;
  }, [scope, orgId]);

  const load = useCallback(async () => {
    if (!scope) return;
    const mine = ++latest.current;
    setRead(null);
    let preview: Preview | null = null;
    try {
      const response = target ? await deleteExpiredRequest('GET', target) : null;
      const body = response?.ok ? await response.json() : null;
      if (body && typeof body.total === 'number' && Array.isArray(body.organizations)) preview = body;
    } catch {
      // Drawn below as a failed read.
    }
    if (latest.current === mine) setRead({ target, preview });
  }, [scope, target]);

  useEffect(() => {
    void load();
    return () => { latest.current += 1; };
  }, [load]);

  const current = read && read.target === target ? read : null;
  const preview = current?.preview ?? null;

  return (
    <ConfirmDialog
      open
      onClose={onClose}
      onConfirm={() => {
        if (preview && target) onConfirm({ ...target, expiredBefore: preview.expiredBefore });
      }}
      title={t('enrollmentKeys.deleteExpiredTitle')}
      message={t('enrollmentKeys.deleteExpiredKept')}
      confirmLabel={t('enrollmentKeys.deleteExpired')}
      variant="destructive"
      isLoading={isLoading}
      confirmDisabled={!preview || preview.total === 0}
      confirmTestId="confirm-delete-expired-keys"
      dialogTestId="delete-expired-dialog"
    >
      <div className="space-y-3 text-sm">
        {canChooseAll && (
          <fieldset className="space-y-2">
            <legend className="sr-only">{t('enrollmentKeys.deleteExpiredScope')}</legend>
            {organization && (
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="delete-expired-scope"
                  checked={scope === 'organization'}
                  onChange={() => setScope('organization')}
                  data-testid="delete-expired-scope-organization"
                />
                {t('enrollmentKeys.deleteExpiredScopeOne', { organization: organization.name })}
              </label>
            )}
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="delete-expired-scope"
                checked={scope === 'all'}
                onChange={() => setScope('all')}
                data-testid="delete-expired-scope-all"
              />
              {t('enrollmentKeys.deleteExpiredScopeAll')}
            </label>
          </fieldset>
        )}
        {scope && (
          <StateRegion label={t('enrollmentKeys.deleteExpiredTitle')}>
            {!current ? (
              <p data-state-loading="" className="text-muted-foreground">{t('enrollmentKeys.deleteExpiredCounting')}</p>
            ) : !preview ? (
              <ErrorState
                size="sm"
                message={t('enrollmentKeys.deleteExpiredCountFailed')}
                onRetry={() => void load()}
                testId="delete-expired-load-error"
              />
            ) : preview.total === 0 ? (
              <p>{t('enrollmentKeys.deleteExpiredNone')}</p>
            ) : scope === 'organization' ? (
              <p className="font-medium">
                {t('enrollmentKeys.deleteExpiredCountOne', {
                  count: preview.total,
                  organization: preview.organizations[0]?.name ?? organization?.name,
                })}
              </p>
            ) : (
              <>
                <p className="font-medium">{t('enrollmentKeys.deleteExpiredCountAll', { count: preview.total })}</p>
                <ul className="mt-1 max-h-40 list-disc overflow-y-auto pl-5" data-testid="delete-expired-organizations">
                  {preview.organizations.map((org) => (
                    <li key={org.orgId}>{org.name} ({org.count})</li>
                  ))}
                </ul>
              </>
            )}
          </StateRegion>
        )}
      </div>
    </ConfirmDialog>
  );
}
