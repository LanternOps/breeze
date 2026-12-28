import { useEffect, useRef, useState, type JSX } from 'react';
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
import { deleteToolSource, discoverToolSource, getToolSource, type ToolSourceDto } from './api';
import { discoveryEnded } from './discoveryEnded';
import { ToolSourceForm } from './ToolSourceForm';

/**
 * Re-discover, edit and delete for a row of the tool sources list: `menu` draws
 * the row's menu, `dialogs` belongs outside the list. Each dialog keeps the
 * source it was opened for, also when the list changes under it.
 */
export function useToolSourceActions({ onSaved, onRead, onDeleted }: {
  onSaved: (saved: ToolSourceDto) => void;
  /** The source as it is after a discovery. */
  onRead: (source: ToolSourceDto) => void;
  onDeleted: (id: string) => void;
}): { menu: (source: ToolSourceDto) => JSX.Element | null; dialogs: JSX.Element; isDiscovering: (id: string) => boolean } {
  const { t } = useTranslation('toolSources');
  const { can } = usePermissions();
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const [editing, setEditing] = useState<ToolSourceDto | null>(null);
  const [deleting, setDeleting] = useState<ToolSourceDto | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [discovering, setDiscovering] = useState<readonly string[]>([]);
  // Ends the reads below when the page is left or the source is deleted.
  const mounted = useRef(true);
  const deleted = useRef(new Set<string>());
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  /** Reads the source until its discovery has ended, for about a minute, like its own page does. */
  const followDiscovery = async (before: ToolSourceDto) => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      if (!mounted.current || deleted.current.has(before.id)) return;
      const now = await getToolSource(fetchWithAuth, before.id).catch(() => null); // The next read tries again.
      if (!mounted.current || deleted.current.has(before.id)) return;
      if (now && discoveryEnded(before, now)) {
        onRead(now);
        return;
      }
    }
    showToast({ type: 'info', message: t('detail.stillDiscovering') });
  };

  const rediscover = async (source: ToolSourceDto) => {
    setDiscovering((ids) => [...ids, source.id]);
    try {
      const result = await runClientAction(() => discoverToolSource(fetchWithAuth, source.id), {
        errorFallback: t('toasts.discoveryFailed'),
        successMessage: (answer) => answer?.warning ? '' : t('toasts.discoveryQueued'),
      });
      if (result?.warning === 'discovery_not_queued') {
        showToast({ type: 'warning', message: t('toasts.rediscoveryNotQueued') });
        return;
      }
      await followDiscovery(source);
    } catch (err) {
      handleActionError(err, t('toasts.discoveryFailed'));
    } finally {
      if (mounted.current) setDiscovering((ids) => ids.filter((id) => id !== source.id));
    }
  };

  const remove = async (source: ToolSourceDto) => {
    setDeleteBusy(true);
    try {
      await runClientAction(() => deleteToolSource(fetchWithAuth, source.id), {
        errorFallback: t('toasts.deleteFailed'),
        successMessage: t('toasts.deleted'),
      });
      deleted.current.add(source.id);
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
    isDiscovering: (id) => discovering.includes(id),
    menu: (source) => (mayChange(source) ? (
      <ActionMenu
        label={t('list.actionsFor', { name: source.name })}
        items={[
          { id: 'rediscover', label: t('detail.rediscover'), disabled: discovering.includes(source.id), onSelect: () => void rediscover(source) },
          { id: 'edit', label: t('detail.edit'), onSelect: () => setEditing(source) },
          { id: 'delete', label: t('detail.delete'), tone: 'destructive', separatorBefore: true, onSelect: () => setDeleting(source) },
        ]}
      />
    ) : null),
    dialogs: (
      <>
        {editing && (
          <Dialog open onClose={() => setEditing(null)} dismissOnBackdrop={false} title={t('form.edit')}>
            <ToolSourceForm
              source={editing}
              onCancel={() => setEditing(null)}
              onSaved={(saved) => {
                setEditing((open) => (open?.id === saved.id ? null : open));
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
