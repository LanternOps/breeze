import { useEffect, useRef, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { ActionError, handleActionError } from '../../lib/runAction';
import { runClientAction } from '../../lib/runClientAction';
import { ActionMenu } from '../shared/ActionMenu';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { showToast } from '../shared/Toast';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { useRead } from '../shared/states';
import { deleteToolSource, discoverToolSource, getToolSource, type ToolSourceDto } from './api';
import { discoveryEnded } from './discoveryEnded';
import { ToolSourceForm } from './ToolSourceForm';

/**
 * Whether the viewer may change a source and its tools. The API refuses the
 * rest: a partner-wide source needs the right to manage every organization.
 */
export function useMayChangeToolSource(): (source: ToolSourceDto) => boolean {
  const { can } = usePermissions();
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  return (source) => can('tool_sources', 'write') && (source.orgId !== null || canManagePartnerWide);
}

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
  const mayChange = useMayChangeToolSource();
  const [editing, setEditing] = useState<ToolSourceDto | null>(null);
  const [deleting, setDeleting] = useState<ToolSourceDto | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState<readonly string[]>([]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // The discoveries that are followed, by source. `before` is the source as it was when its
  // discovery started; an entry that is gone or replaced ends the reads of the one before.
  const followed = useRef(new Map<string, { before: ToolSourceDto }>());
  const markDiscovering = (id: string, on: boolean) => {
    if (mounted.current) setDiscovering((ids) => [...ids.filter((other) => other !== id), ...(on ? [id] : [])]);
  };

  /** Reads the source until its discovery has ended, for about a minute, like its own page does. */
  const followDiscovery = async (before: ToolSourceDto) => {
    const { id } = before;
    const entry = { before };
    const isFollowed = () => mounted.current && followed.current.get(id) === entry;
    followed.current.set(id, entry);
    markDiscovering(id, true);
    let ended: ToolSourceDto | null = null;
    for (let attempt = 0; attempt < 20 && !ended; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      if (!isFollowed()) return;
      const now = await getToolSource(fetchWithAuth, id).catch(() => null); // The next read tries again.
      if (!isFollowed()) return;
      // An answer from before an edit that was saved meanwhile says nothing about the source as it is now.
      if (now && now.updatedAt >= entry.before.updatedAt && discoveryEnded(entry.before, now)) ended = now;
    }
    followed.current.delete(id);
    markDiscovering(id, false);
    if (ended) onRead(ended);
    else showToast({ type: 'info', message: t('detail.stillDiscovering') });
  };

  const rediscover = async (source: ToolSourceDto) => {
    markDiscovering(source.id, true);
    // The list can be older than the last discovery, whose end would then count as the end of this one.
    let before = source;
    let queued = false;
    try {
      const result = await runClientAction(async () => {
        before = await getToolSource(fetchWithAuth, source.id);
        return discoverToolSource(fetchWithAuth, source.id);
      }, {
        errorFallback: t('toasts.discoveryFailed'),
        successMessage: (answer) => answer?.warning ? '' : t('toasts.discoveryQueued'),
      });
      queued = result?.warning !== 'discovery_not_queued';
      if (!queued) showToast({ type: 'warning', message: t('toasts.rediscoveryNotQueued') });
    } catch (err) {
      handleActionError(err, t('toasts.discoveryFailed'));
    }
    if (followed.current.has(source.id)) return; // An edit saved meanwhile started one that is newer.
    if (queued) void followDiscovery(before);
    else markDiscovering(source.id, false);
  };

  const saved = (source: ToolSourceDto, startsDiscovery: boolean) => {
    setEditing((open) => (open?.id === source.id ? null : open));
    onSaved(source);
    const entry = followed.current.get(source.id);
    if (startsDiscovery) void followDiscovery(source);
    // The edit moved `updatedAt`, which must not read as the end of a discovery that failed.
    else if (entry) entry.before = { ...entry.before, updatedAt: source.updatedAt };
  };

  const remove = async (source: ToolSourceDto) => {
    setDeletingId(source.id);
    try {
      await runClientAction(async () => {
        try {
          await deleteToolSource(fetchWithAuth, source.id);
          return 'deleted';
        } catch (err) {
          if (err instanceof ActionError && err.status === 404) return 'gone';
          throw err;
        }
      }, {
        errorFallback: t('toasts.deleteFailed'),
        successMessage: (outcome) => outcome === 'gone' ? t('toasts.alreadyDeleted') : t('toasts.deleted'),
      });
      followed.current.delete(source.id);
      onDeleted(source.id);
    } catch (err) {
      handleActionError(err, t('toasts.deleteFailed'));
    } finally {
      setDeletingId((id) => (id === source.id ? null : id));
      setDeleting((open) => (open?.id === source.id ? null : open));
    }
  };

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
            <EditToolSource sourceId={editing.id} onCancel={() => setEditing(null)} onSaved={saved} />
          </Dialog>
        )}
        <ConfirmDialog
          open={deleting !== null}
          onClose={() => setDeleting(null)}
          onConfirm={() => deleting && void remove(deleting)}
          title={deleting ? t('list.deleteTitle', { name: deleting.name }) : ''}
          message={t('detail.deleteConfirm')}
          confirmLabel={t('detail.delete')}
          isLoading={deleting !== null && deletingId === deleting.id}
          dialogTestId="tool-source-delete-dialog"
          confirmTestId="tool-source-delete-confirm"
        />
      </>
    ),
  };
}

/** The edit form over the source as it is now: the list's row can be older than a colleague's change. */
function EditToolSource({ sourceId, onCancel, onSaved }: {
  sourceId: string;
  onCancel: () => void;
  onSaved: (saved: ToolSourceDto, startsDiscovery: boolean) => void;
}): JSX.Element {
  const { t } = useTranslation('toolSources');
  const read = useRead(sourceId, (id) => getToolSource(fetchWithAuth, id));
  if (read.data) return <ToolSourceForm source={read.data} onCancel={onCancel} onSaved={onSaved} />;
  if (read.error) {
    return <LoadErrorState error={read.error} onRetry={read.reload} title={t('detail.loadFailed')} testId="tool-source-edit-error" />;
  }
  return <LoadingState layout="record" testId="tool-source-edit-loading" />;
}
