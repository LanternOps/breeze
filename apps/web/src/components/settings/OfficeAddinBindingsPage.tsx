import '@/lib/i18n';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, handleActionError, runAction } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { ListPager } from '../shared/list/ListPager';
import { PageHeader } from '../shared/PageHeader';
import { SortableTh } from '../shared/SortableTh';
import { ReadRegion, readBody, useRead } from '../shared/states';
import { UserLink } from '../remote/UserLink';
import { useSortedPages } from './useSortedPages';
import { useTakenOut } from './useTakenOut';
import { formatDateTime } from '@/lib/dateTimeFormat';

type Binding = {
  id: string;
  userId: string;
  userName: string;
  userEmail: string;
  entraTenantId: string;
  mfaVerifiedAt: string;
  createdAt: string;
};

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

const NONE: Binding[] = [];

/**
 * Partner admin surface for the Outlook tech add-in's Entra identity → Breeze
 * technician bindings (Task 13, spec §2.2/§9). Lists active bindings for the
 * caller's own partner and lets a partner-wide admin (or system scope) revoke
 * one — revoking signs the technician out of the add-in everywhere (the API
 * also tears down every live techaddin: Redis session).
 */
export default function OfficeAddinBindingsPage() {
  const { t } = useTranslation('settings');
  const [confirmTarget, setConfirmTarget] = useState<Binding | null>(null);
  const [revoking, setRevoking] = useState(false);

  const read = useRead<Binding[]>(
    '/office-addin/bindings',
    async (url, signal) => {
      const response = await fetchWithAuth(url);
      if (response.status === 401 && !signal.aborted) UNAUTHORIZED();
      return (await readBody<{ bindings?: Binding[] }>(response)).bindings ?? [];
    },
    { keepOnFailure: (rows) => rows.length > 0 },
  );
  const { takeOut, isTakenOut } = useTakenOut(read);
  const rows = (read.data ?? NONE).filter((binding) => !isTakenOut(binding.id));
  const list = useSortedPages({
    rows,
    testId: 'office-addin-bindings',
    valueOf: {
      user: (binding) => binding.userName,
      tenant: (binding) => binding.entraTenantId,
      bound: (binding) => Date.parse(binding.createdAt),
      verified: (binding) => Date.parse(binding.mfaVerifiedAt),
    },
  });

  const openConfirm = (binding: Binding) => setConfirmTarget(binding);
  const closeConfirm = () => setConfirmTarget(null);

  const confirmRevoke = async () => {
    if (!confirmTarget) return;
    const { id } = confirmTarget;
    const settle = () => {
      takeOut(id);
      setConfirmTarget(null);
      read.reload();
    };
    setRevoking(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/office-addin/bindings/${id}`, { method: 'DELETE' }),
        errorFallback: t('officeAddinBindings.revokeFailed'),
        successMessage: t('officeAddinBindings.revoked'),
        onUnauthorized: UNAUTHORIZED,
      });
      settle();
    } catch (error) {
      // Revoked meanwhile: there is nothing left to ask.
      if (error instanceof ActionError && error.status === 404) settle();
      handleActionError(error, t('officeAddinBindings.revokeFailed'));
    } finally {
      setRevoking(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader title={t('officeAddinBindings.title')} description={t('officeAddinBindings.description')} />

      <ReadRegion read={read} label={t('officeAddinBindings.title')} errorTitle={t('officeAddinBindings.loadFailed')} layout="rows" testId="office-addin-bindings">
      {(bindings) => (
      <div className="rounded-md border">
      <div className="overflow-x-auto">
        <table className="min-w-full divide-y" data-testid="office-addin-bindings-table">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs text-muted-foreground">
              <SortableTh {...list.column('user', t('officeAddinBindings.user'))} className="px-4 py-3" />
              <SortableTh {...list.column('tenant', t('officeAddinBindings.entraTenant'))} className="px-4 py-3" />
              <SortableTh {...list.column('bound', t('officeAddinBindings.boundOn'))} className="px-4 py-3" />
              <SortableTh {...list.column('verified', t('officeAddinBindings.mfaVerified'))} className="px-4 py-3" />
              <th className="sticky right-0 bg-muted px-4 py-3 text-right font-medium">{t('officeAddinBindings.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.length === 0 ? (
              // The last one was just revoked: what is left is known once the list was read again.
              <tr>
                <td colSpan={5} className="px-4 py-12 text-center text-sm text-muted-foreground">
                  {bindings.length === 0 ? t('officeAddinBindings.empty') : read.loading ? t('common:states.loading') : null}
                </td>
              </tr>
            ) : (
              list.pageRows.map((binding) => (
                <tr key={binding.id} className="transition hover:bg-muted/40">
                  <td className="px-4 py-3 text-sm">
                    <div className="font-medium"><UserLink id={binding.userId} name={binding.userName} /></div>
                    <div className="text-xs text-muted-foreground">{binding.userEmail}</div>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-muted-foreground">{binding.entraTenantId}</td>
                  <td className="px-4 py-3 text-sm text-muted-foreground">{formatDateTime(binding.createdAt)}</td>
                  <td className="px-4 py-3 text-sm text-muted-foreground">{formatDateTime(binding.mfaVerifiedAt)}</td>
                  <td className="sticky right-0 bg-card px-4 py-3 text-right">
                    <button
                      type="button"
                      data-testid={`revoke-binding-${binding.id}`}
                      onClick={() => openConfirm(binding)}
                      className="rounded-md border border-destructive/40 px-3 py-1 text-xs font-medium text-destructive hover:bg-destructive/10"
                    >
                      {t('officeAddinBindings.revoke')}
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {list.pager && <ListPager {...list.pager} />}
      </div>
      )}
      </ReadRegion>

      <ConfirmDialog
        open={confirmTarget !== null}
        onClose={closeConfirm}
        onConfirm={() => void confirmRevoke()}
        isLoading={revoking}
        title={t('officeAddinBindings.confirmTitle')}
        message={t('officeAddinBindings.confirmBody', { name: confirmTarget?.userName ?? '' })}
        cancelLabel={t('officeAddinBindings.cancel')}
        confirmLabel={t('officeAddinBindings.confirmRevoke')}
        confirmTestId="confirm-revoke-binding"
      />
    </div>
  );
}
