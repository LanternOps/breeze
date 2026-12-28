import { useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { handleActionError } from '../../lib/runAction';
import { runClientAction } from '../../lib/runClientAction';
import { ActionMenu } from '../shared/ActionMenu';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { showToast } from '../shared/Toast';
import { deleteToolSource, discoverToolSource, type ToolSourceDto } from './api';
import { ToolSourceForm } from './ToolSourceForm';

/**
 * Re-discover, edit and delete for a row of the tool sources list: `menu` draws
 * the row's menu, `dialogs` belongs outside the list. Each dialog keeps the
 * source it was opened for, also when the list changes under it.
 */
export function useToolSourceActions({ onSaved, onDeleted }: {
  onSaved: (saved: ToolSourceDto) => void;
  onDeleted: (id: string) => void;
}): { menu: (source: ToolSourceDto) => JSX.Element | null; dialogs: JSX.Element } {
  const { t } = useTranslation('toolSources');
  const { can } = usePermissions();
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const [editing, setEditing] = useState<ToolSourceDto | null>(null);
  const [deleting, setDeleting] = useState<ToolSourceDto | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [discoveringId, setDiscoveringId] = useState<string | null>(null);

  const rediscover = async (source: ToolSourceDto) => {
    setDiscoveringId(source.id);
    try {
      const result = await runClientAction(() => discoverToolSource(fetchWithAuth, source.id), {
        errorFallback: t('toasts.discoveryFailed'),
        successMessage: (answer) => answer?.warning ? '' : t('toasts.discoveryQueued'),
      });
      if (result?.warning === 'discovery_not_queued') {
        showToast({ type: 'warning', message: t('toasts.rediscoveryNotQueued') });
      }
    } catch (err) {
      handleActionError(err, t('toasts.discoveryFailed'));
    } finally {
      setDiscoveringId((id) => (id === source.id ? null : id));
    }
  };

  const remove = async (source: ToolSourceDto) => {
    setDeleteBusy(true);
    try {
      await runClientAction(() => deleteToolSource(fetchWithAuth, source.id), {
        errorFallback: t('toasts.deleteFailed'),
        successMessage: t('toasts.deleted'),
      });
      onDeleted(source.id);
    } catch (err) {
      handleActionError(err, t('toasts.deleteFailed'));
    } finally {
      setDeleteBusy(false);
      setDeleting((open) => (open?.id === source.id ? null : open));
    }
  };

  // The API refuses the rest: a partner-wide source needs the right to manage every organization.
  const mayChange = (source: ToolSourceDto) =>
    can('tool_sources', 'write') && (source.orgId !== null || canManagePartnerWide);

  return {
    menu: (source) => (mayChange(source) ? (
      <ActionMenu
        label={t('list.actionsFor', { name: source.name })}
        items={[
          { id: 'rediscover', label: t('detail.rediscover'), disabled: discoveringId === source.id, onSelect: () => void rediscover(source) },
          { id: 'edit', label: t('detail.edit'), onSelect: () => setEditing(source) },
          { id: 'delete', label: t('detail.delete'), tone: 'destructive', separatorBefore: true, onSelect: () => setDeleting(source) },
        ]}
      />
    ) : null),
    dialogs: (
      <>
        {editing && (
          <Dialog open onClose={() => setEditing(null)} title={t('form.edit')}>
            <ToolSourceForm
              source={editing}
              onCancel={() => setEditing(null)}
              onSaved={(saved) => {
                setEditing(null);
                onSaved(saved);
              }}
            />
          </Dialog>
        )}
        <ConfirmDialog
          open={deleting !== null}
          onClose={() => setDeleting(null)}
          onConfirm={() => deleting && void remove(deleting)}
          title={deleting ? t('list.deleteTitle', { name: deleting.name }) : ''}
          message={t('detail.deleteConfirm')}
          confirmLabel={t('detail.delete')}
          isLoading={deleteBusy}
          dialogTestId="tool-source-delete-dialog"
          confirmTestId="tool-source-delete-confirm"
        />
      </>
    ),
  };
}
