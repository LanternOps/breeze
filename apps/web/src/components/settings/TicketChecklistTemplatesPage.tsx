import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { ArrowDown, ArrowUp, Plus, Pencil, Trash2, ListChecks, Copy } from 'lucide-react';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useDefaultOwnerScope, type OwnerScope } from '../../hooks/useDefaultOwnerScope';
import {
  addChecklistTemplateItem,
  createChecklistTemplate,
  deleteChecklistTemplate,
  duplicateChecklistTemplate,
  listChecklistTemplates,
  removeChecklistTemplateItem,
  reorderChecklistTemplateItems,
  updateChecklistTemplate,
  updateChecklistTemplateItem,
  type ChecklistTemplate,
  type ChecklistTemplateItem,
} from '../../lib/api/ticketChecklistTemplates';
import { ActionError, handleActionError } from '../../lib/runAction';
import { runClientAction } from '../../lib/runClientAction';
import { usePermissions } from '../../lib/permissions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { showToast } from '../shared/Toast';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { useDiscardGuard } from './useDiscardGuard';
import { useUnsavedForm } from './unsavedForms';
import { OwnerOrgName } from './OrgName';
import { SortedList } from './SortedList';

type ModalMode = 'closed' | 'create' | 'edit';

/** The answers to a write that was built on steps somebody else has changed since. */
const isStale = (status: number) => status === 400 || status === 404 || status === 409;

const CLOSED_FORM = { name: '', description: '', instructions: '', isActive: true };

interface LoadFailure {
  failed: LoadError;
}

const inputClass =
  'h-9 w-full rounded-md border bg-background px-2 py-1.5 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';
const labelClass = 'block text-xs font-medium text-muted-foreground';

/**
 * Partner-wide (or org-owned) ticket checklist templates, authored once and
 * applied to any ticket (feature #5808 W02, spec §7). Ownership follows the
 * CLAUDE.md "Partner-Wide First" playbook — the same create-only selector, the
 * same "All orgs" badge and the same TWO-flag capability gate as
 * DeliverableTemplatesPage.tsx. Every mutation goes through `runClientAction`
 * so a failure is always shown to the user (CLAUDE.md "Web Mutation Handlers").
 */
export default function TicketChecklistTemplatesPage() {
  const { t } = useTranslation('checklists');
  const uid = useId();

  const [templates, setTemplates] = useState<ChecklistTemplate[] | LoadFailure | null>(null);

  // TWO flags, not one: partner scope alone is not permission to author
  // partner-wide state — the user must also carry canManagePartnerWide.
  const { isPartnerScope, defaultOwnerScope } = useDefaultOwnerScope();
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const showOwnerScope = isPartnerScope && canManagePartnerWide;

  const [modalMode, setModalMode] = useState<ModalMode>('closed');
  const [selected, setSelected] = useState<ChecklistTemplate | null>(null);
  const [formName, setFormName] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formInstructions, setFormInstructions] = useState('');
  const [formIsActive, setFormIsActive] = useState(true);
  const [formOwnerScope, setFormOwnerScope] = useState<OwnerScope>(defaultOwnerScope);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [duplicatingId, setDuplicatingId] = useState<string | null>(null);
  // One step is written at a time: a new one (`item` null) or the text of a stored one.
  const [itemEditor, setItemEditor] = useState<{ templateId: string; item: ChecklistTemplateItem | null } | null>(null);
  const [itemLabel, setItemLabel] = useState('');
  const [itemSubmitting, setItemSubmitting] = useState(false);
  // What a question is about, also when the list changes under it.
  const [deleting, setDeleting] = useState<ChecklistTemplate | null>(null);
  const [deletingItem, setDeletingItem] = useState<{ tpl: ChecklistTemplate; item: ChecklistTemplateItem } | null>(null);

  // Every write route asks for tickets:write.
  const { can } = usePermissions();
  const canWrite = can('tickets', 'write');
  /** A partner-wide template is visible to everyone but editable only by a full-partner admin. */
  const canMutate = (tpl: ChecklistTemplate) => canWrite && (tpl.orgId !== null || canManagePartnerWide);

  const opened = selected
    ? { name: selected.name, description: selected.description ?? '', instructions: selected.instructions ?? '', isActive: selected.isActive }
    : CLOSED_FORM;
  const formDirty = modalMode !== 'closed' && (
    formName !== opened.name || formDescription !== opened.description
    || formInstructions !== opened.instructions || formIsActive !== opened.isActive
  );
  const itemDirty = itemEditor !== null && itemLabel.trim() !== (itemEditor.item?.label ?? '');
  useUnsavedForm(formDirty || itemDirty);
  // Another step, or Cancel, drops the text of the open one, so it asks.
  const nextItem = useRef<typeof itemEditor>(null);
  const { requestClose: requestItemClose, discardDialog: itemDiscardDialog } = useDiscardGuard({
    dirty: itemDirty,
    busy: itemSubmitting,
    onClose: () => {
      setItemLabel(nextItem.current?.item?.label ?? '');
      setItemEditor(nextItem.current);
    },
  });
  const openItem = (next: typeof itemEditor) => {
    nextItem.current = next;
    requestItemClose();
  };

  const load = useCallback(async () => {
    try {
      setTemplates(await listChecklistTemplates(fetchWithAuth, { includeInactive: true }));
    } catch (err) {
      console.error('[TicketChecklistTemplatesPage] failed to load templates', err);
      const failed = loadErrorFromThrown(err);
      if (failed) setTemplates({ failed });
    }
  }, []);

  const retryLoad = () => {
    setTemplates(null);
    void load();
  };

  useEffect(() => {
    void load();
  }, [load]);

  const resetForm = () => {
    setFormName('');
    setFormDescription('');
    setFormInstructions('');
    setFormIsActive(true);
    setFormError(null);
  };

  const openCreate = () => {
    resetForm();
    setSelected(null);
    setFormOwnerScope(defaultOwnerScope);
    setModalMode('create');
  };

  const openEdit = (tpl: ChecklistTemplate) => {
    setSelected(tpl);
    setFormName(tpl.name);
    setFormDescription(tpl.description ?? '');
    setFormInstructions(tpl.instructions ?? '');
    setFormIsActive(tpl.isActive);
    setFormError(null);
    setModalMode('edit');
  };

  const closeModal = () => {
    setModalMode('closed');
    setSelected(null);
    resetForm();
  };
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: formDirty, busy: submitting, onClose: closeModal });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = formName.trim();
    if (!name) return;

    setSubmitting(true);
    setFormError(null);
    try {
      const description = formDescription.trim() ? formDescription.trim() : null;
      const instructions = formInstructions.trim() ? formInstructions.trim() : null;

      if (modalMode === 'edit' && selected) {
        // NOTE: no ownerScope in this body. Ownership is create-only — the API
        // rejects it with a 400, so offering it here would promise a re-homing
        // that cannot happen.
        const saved = await runClientAction(
          () =>
            updateChecklistTemplate(fetchWithAuth, selected.id, {
              name,
              description,
              instructions,
              isActive: formIsActive,
            }),
          { errorFallback: t('templates.errors.saveFailed'), successMessage: t('templates.toast.saved') },
        );
        setTemplates((prev) =>
          Array.isArray(prev) ? prev.map((x) => (x.id === saved.id ? saved : x)) : prev,
        );
      } else {
        const ownerScope: OwnerScope =
          showOwnerScope && formOwnerScope === 'partner' ? 'partner' : 'organization';
        // currentOrgId can be null during the org-context unresolved window;
        // omit orgId entirely rather than send a literal null, which the schema
        // (`orgId` is `.optional()`, not `.nullable()`) would reject.
        const orgId = ownerScope === 'organization' && currentOrgId ? currentOrgId : undefined;
        const created = await runClientAction(
          () =>
            createChecklistTemplate(fetchWithAuth, {
              ownerScope,
              ...(orgId ? { orgId } : {}),
              name,
              description,
              instructions,
              items: [],
            }),
          { errorFallback: t('templates.errors.saveFailed'), successMessage: t('templates.toast.created') },
        );
        setTemplates((prev) => (Array.isArray(prev) ? [...prev, created] : [created]));
      }
      closeModal();
    } catch (err) {
      // A 403 PARTNER_WIDE_WRITE_DENIED must be VISIBLE, not a silent no-op.
      if (err instanceof ActionError && err.status !== 401) setFormError(err.message);
      handleActionError(err, t('templates.errors.saveFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (tpl: ChecklistTemplate) => {
    setSubmitting(true);
    try {
      await runClientAction(() => deleteChecklistTemplate(fetchWithAuth, tpl.id), {
        errorFallback: t('templates.errors.saveFailed'),
        successMessage: t('templates.toast.deleted'),
      });
      setTemplates((prev) => (Array.isArray(prev) ? prev.filter((x) => x.id !== tpl.id) : prev));
      setItemEditor((open) => (open?.templateId === tpl.id ? null : open));
      setDeleting(null);
    } catch (err) {
      handleActionError(err, t('templates.errors.saveFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  // #9180: the copy keeps the source's owner (the server enforces it), so no
  // scope is asked for. The list is name-sorted, so the copy is slotted in place.
  const handleDuplicate = async (tpl: ChecklistTemplate) => {
    if (duplicatingId) return; // a double-click must not mint "Copy of X (2)"
    setDuplicatingId(tpl.id);
    try {
      const copy = await runClientAction(() => duplicateChecklistTemplate(fetchWithAuth, tpl.id), {
        errorFallback: t('templates.errors.duplicateFailed'),
        successMessage: (c) => t('templates.duplicateSuccess', { name: c.name }),
      });
      setTemplates((prev) =>
        Array.isArray(prev) ? [...prev, copy].sort((a, b) => a.name.localeCompare(b.name)) : prev,
      );
    } catch (err) {
      handleActionError(err, t('templates.errors.duplicateFailed'));
    } finally {
      setDuplicatingId(null);
    }
  };

  const changeItems = (templateId: string, change: (items: ChecklistTemplateItem[]) => ChecklistTemplateItem[]) =>
    setTemplates((prev) =>
      Array.isArray(prev)
        ? prev.map((tpl) => (tpl.id === templateId ? { ...tpl, items: change(tpl.items) } : tpl))
        : prev,
    );

  /** A write to a step was refused: read the template again, and say what happened to it. */
  const rereadSteps = async (tpl: ChecklistTemplate, refused: ActionError) => {
    const say = (message: string) => showToast({ type: 'error', message });
    let fresh: ChecklistTemplate | undefined;
    try {
      fresh = (await listChecklistTemplates(fetchWithAuth, { includeInactive: true })).find((x) => x.id === tpl.id);
    } catch (err) {
      console.error('[TicketChecklistTemplatesPage] failed to read the steps again', err);
      say(refused.message);
      return;
    }
    if (!fresh) {
      setTemplates((prev) => (Array.isArray(prev) ? prev.filter((x) => x.id !== tpl.id) : prev));
      setItemEditor((open) => (open?.templateId === tpl.id ? null : open));
      setDeletingItem(null);
      say(t('templates.errors.templateGone', { name: tpl.name }));
      return;
    }
    const { items } = fresh;
    changeItems(tpl.id, () => items);
    setDeletingItem((asked) => (asked && !items.some((i) => i.id === asked.item.id) ? null : asked));
    const renamed = itemEditor?.templateId === tpl.id ? itemEditor.item : null;
    if (renamed && !items.some((i) => i.id === renamed.id)) {
      // The row of the step is gone, the typed text is not.
      setItemEditor({ templateId: tpl.id, item: null });
      say(t('templates.errors.stepGone', { name: renamed.label }));
      return;
    }
    const same = items.length === tpl.items.length
      && items.every((i, at) => i.id === tpl.items[at]?.id && i.label === tpl.items[at]?.label);
    say(same ? refused.message : t('templates.errors.stepsChanged', { name: tpl.name }));
  };

  /** One write to the steps of a template: only one runs at a time, and it says how it went. */
  const writeItems = async (tpl: ChecklistTemplate, write: () => Promise<void>) => {
    if (itemSubmitting) return;
    setItemSubmitting(true);
    try {
      await write();
    } catch (err) {
      if (err instanceof ActionError && isStale(err.status)) await rereadSteps(tpl, err);
      else handleActionError(err, t('templates.errors.saveFailed'));
    } finally {
      setItemSubmitting(false);
    }
  };

  const handleSaveItem = (e: React.FormEvent, tpl: ChecklistTemplate) => {
    e.preventDefault();
    const label = itemLabel.trim();
    const item = itemEditor?.item;
    if (!label) return;
    if (item && label === item.label) {
      setItemEditor(null);
      return;
    }
    void writeItems(tpl, async () => {
      const saved = await runClientAction(
        () =>
          item
            ? updateChecklistTemplateItem(fetchWithAuth, item.id, { label })
            : addChecklistTemplateItem(fetchWithAuth, tpl.id, {
                label,
                sortOrder: Math.max(-1, ...tpl.items.map((i) => i.sortOrder)) + 1,
              }),
        {
          errorFallback: t('templates.errors.saveFailed'),
          suppressErrorToast: isStale,
          successMessage: item ? t('templates.toast.stepSaved') : t('templates.toast.stepAdded'),
        },
      );
      changeItems(tpl.id, (items) => (item ? items.map((i) => (i.id === item.id ? saved : i)) : [...items, saved]));
      setItemEditor(null);
    });
  };

  const handleRemoveItem = (tpl: ChecklistTemplate, item: ChecklistTemplateItem) =>
    writeItems(tpl, async () => {
      await runClientAction(() => removeChecklistTemplateItem(fetchWithAuth, item.id), {
        errorFallback: t('templates.errors.saveFailed'),
        suppressErrorToast: isStale,
        successMessage: t('templates.toast.stepDeleted'),
      });
      changeItems(tpl.id, (items) => items.filter((i) => i.id !== item.id));
      setItemEditor((open) => (open?.item?.id === item.id ? null : open));
      setDeletingItem(null);
    });

  const handleMoveItem = (tpl: ChecklistTemplate, index: number, dir: -1 | 1) =>
    writeItems(tpl, async () => {
      const ids = tpl.items.map((i) => i.id);
      [ids[index], ids[index + dir]] = [ids[index + dir], ids[index]];
      await runClientAction(() => reorderChecklistTemplateItems(fetchWithAuth, tpl.id, ids), {
        errorFallback: t('errors.reorderFailed'),
        suppressErrorToast: isStale,
        successMessage: t('templates.toast.orderSaved'),
      });
      changeItems(tpl.id, (items) =>
        ids.flatMap((id, sortOrder) => {
          const moved = items.find((i) => i.id === id);
          return moved ? [{ ...moved, sortOrder }] : [];
        }),
      );
    });

  const itemActions = (tpl: ChecklistTemplate, item: ChecklistTemplateItem, index: number) => [
    { id: 'up', label: t('actions.moveUp'), icon: ArrowUp, disabled: index === 0, onClick: () => void handleMoveItem(tpl, index, -1) },
    { id: 'down', label: t('actions.moveDown'), icon: ArrowDown, disabled: index === tpl.items.length - 1, onClick: () => void handleMoveItem(tpl, index, 1) },
    { id: 'edit', label: t('actions.edit'), icon: Pencil, disabled: false, onClick: () => openItem({ templateId: tpl.id, item }) },
    { id: 'remove', label: t('actions.delete'), icon: Trash2, disabled: false, onClick: () => setDeletingItem({ tpl, item }) },
  ];

  const itemForm = (tpl: ChecklistTemplate) => (
    <form
      onSubmit={(e) => handleSaveItem(e, tpl)}
      className="flex items-center gap-2 px-4 py-3"
      data-testid="checklist-template-item-form"
    >
      <input
        aria-label={t('templates.stepLabelPlaceholder')}
        data-testid={itemEditor?.item ? 'checklist-template-item-rename' : 'checklist-template-item-label'}
        className={inputClass}
        value={itemLabel}
        onChange={(e) => setItemLabel(e.target.value)}
        maxLength={500}
        autoFocus
      />
      <button
        type="submit"
        data-testid="checklist-template-item-submit"
        disabled={itemSubmitting || !itemLabel.trim()}
        className="h-9 shrink-0 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground disabled:opacity-50"
      >
        {t('templates.save')}
      </button>
      <button
        type="button"
        data-testid="checklist-template-item-cancel"
        disabled={itemSubmitting}
        onClick={() => openItem(null)}
        className="h-9 shrink-0 rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
      >
        {t('templates.cancel')}
      </button>
    </form>
  );

  return (
    <div className="space-y-6" data-testid="checklist-templates-page">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold">{t('templates.title')}</h2>
          <p className="text-sm text-muted-foreground">{t('templates.subtitle')}</p>
        </div>
        {canWrite && Array.isArray(templates) && (
          <button
            type="button"
            data-testid="checklist-template-add"
            onClick={openCreate}
            className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <Plus className="h-4 w-4" />
            {t('templates.create')}
          </button>
        )}
      </div>

      <StateRegion label={t('templates.title')}>
      {templates === null ? (
        <LoadingState layout="rows" testId="checklist-templates-loading" />
      ) : !Array.isArray(templates) ? (
        <LoadErrorState error={templates.failed} onRetry={retryLoad} title={t('templates.errors.loadFailed')} testId="checklist-templates-error" />
      ) : templates.length === 0 ? (
        <div className="rounded-lg border bg-card p-8 text-center">
          <ListChecks className="mx-auto h-12 w-12 text-muted-foreground" />
          <p className="mt-4 text-sm text-muted-foreground">{t('templates.empty')}</p>
        </div>
      ) : (
        <SortedList rows={templates} testId="checklist-templates" inAddress={false} valueOf={{ name: (row) => row.name }} labels={{ name: t('common:labels.name') }}>
        {(rows) => <div className="space-y-4">
          {rows.map((tpl) => (
            <div
              key={tpl.id}
              className="rounded-lg border bg-card"
              data-testid={`checklist-template-${tpl.id}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
                <div className="font-medium">
                  {tpl.name}{' '}
                  <OwnerOrgName orgId={tpl.orgId} testId={`checklist-template-org-${tpl.id}`} />
                  {tpl.orgId === null && (
                    <span
                      data-testid="checklist-template-all-orgs-badge"
                      className="ml-2 rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary"
                    >
                      {t('templates.allOrganizations')}
                    </span>
                  )}
                  {!tpl.isActive && (
                    <span
                      data-testid={`checklist-template-inactive-${tpl.id}`}
                      className="ml-2 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                    >
                      {t('templates.inactive')}
                    </span>
                  )}
                  {tpl.description && (
                    <p className="text-xs font-normal text-muted-foreground">{tpl.description}</p>
                  )}
                </div>
                {canMutate(tpl) && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      data-testid={`checklist-template-edit-${tpl.id}`}
                      onClick={() => openEdit(tpl)}
                      className="inline-flex h-8 w-8 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                      title={t('actions.edit')}
                    >
                      <Pencil className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      data-testid={`checklist-template-duplicate-${tpl.id}`}
                      onClick={() => void handleDuplicate(tpl)}
                      disabled={duplicatingId !== null}
                      className="inline-flex h-8 w-8 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                      title={t('templates.duplicate')}
                      aria-label={t('templates.duplicate')}
                    >
                      <Copy className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      data-testid={`checklist-template-delete-${tpl.id}`}
                      onClick={() => setDeleting(tpl)}
                      className="inline-flex h-8 w-8 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-destructive"
                      title={t('templates.delete')}
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                )}
              </div>

              <div className="divide-y">
                {tpl.items.map((item, index) => (
                  itemEditor?.item?.id === item.id ? <Fragment key={item.id}>{itemForm(tpl)}</Fragment> : (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-3 px-4 py-2 text-sm"
                    data-testid={`checklist-template-item-${item.id}`}
                  >
                    <span className="min-w-0 break-words" data-testid={`checklist-template-step-label-${item.id}`}>{item.label}</span>
                    {canMutate(tpl) && (
                      <div className="flex shrink-0 items-center gap-1">
                        {itemActions(tpl, item, index).map(({ id, label, icon: Icon, disabled, onClick }) => (
                          <button
                            key={id}
                            type="button"
                            onClick={onClick}
                            disabled={itemSubmitting || disabled}
                            className={`inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-muted disabled:opacity-40 ${id === 'remove' ? 'hover:text-destructive' : 'hover:text-foreground'}`}
                            title={label}
                            aria-label={`${label}: ${item.label}`}
                            data-testid={`checklist-template-item-${id}-${item.id}`}
                          >
                            <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  )
                ))}

                {canMutate(tpl) &&
                  (itemEditor?.templateId === tpl.id && itemEditor.item === null ? (
                    itemForm(tpl)
                  ) : (
                    <button
                      type="button"
                      data-testid={`checklist-template-add-step-${tpl.id}`}
                      onClick={() => openItem({ templateId: tpl.id, item: null })}
                      className="w-full px-4 py-2 text-left text-sm text-muted-foreground hover:text-foreground"
                    >
                      {t('templates.addStep')}
                    </button>
                  ))}
              </div>
            </div>
          ))}
        </div>}
        </SortedList>
      )}
      </StateRegion>

      <Dialog
        open={modalMode !== 'closed'}
        onClose={requestClose}
        title={modalMode === 'create' ? t('templates.create') : t('actions.edit')}
        labelledBy={`${uid}-title`}
        className="max-h-[90vh] overflow-y-auto p-6"
      >
            <h2 id={`${uid}-title`} className="text-lg font-semibold">
              {modalMode === 'create' ? t('templates.create') : t('actions.edit')}
            </h2>
            <form onSubmit={(e) => void handleSubmit(e)} className="mt-4 space-y-3">
              <div>
                <label htmlFor={`${uid}-name`} className={labelClass}>
                  {t('templates.name')}
                </label>
                <input
                  id={`${uid}-name`}
                  data-testid="checklist-template-name"
                  className={inputClass}
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  maxLength={200}
                />
              </div>

              <div>
                <label htmlFor={`${uid}-description`} className={labelClass}>
                  {t('templates.description')}
                </label>
                <textarea
                  id={`${uid}-description`}
                  data-testid="checklist-template-description"
                  className={inputClass}
                  rows={2}
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  maxLength={2000}
                />
              </div>

              <div>
                <label htmlFor={`${uid}-instructions`} className={labelClass}>
                  {t('templates.instructions')}
                </label>
                <textarea
                  id={`${uid}-instructions`}
                  data-testid="checklist-template-instructions"
                  className={inputClass}
                  rows={3}
                  value={formInstructions}
                  onChange={(e) => setFormInstructions(e.target.value)}
                  maxLength={10000}
                />
                <p
                  className="mt-1 text-xs text-muted-foreground"
                  data-testid="checklist-template-instructions-hint"
                >
                  {t('templates.instructionsHint')}
                </p>
              </div>

              {modalMode === 'edit' && (
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    data-testid="checklist-template-active"
                    checked={formIsActive}
                    onChange={(e) => setFormIsActive(e.target.checked)}
                  />
                  {t('templates.isActive')}
                </label>
              )}

              {/* Create-only, and only for a partner admin. Ownership cannot be
                  changed afterwards, so a selector on edit would promise a
                  re-homing the API refuses with a 400. */}
              {modalMode === 'create' && showOwnerScope && (
                <fieldset
                  className="space-y-2 rounded-md border p-3"
                  data-testid="checklist-template-owner"
                >
                  <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">
                    {t('templates.scope')}
                  </legend>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="checklistTemplateOwnerScope"
                      value="partner"
                      data-testid="checklist-template-owner-partner"
                      checked={formOwnerScope === 'partner'}
                      onChange={() => setFormOwnerScope('partner')}
                    />
                    {t('templates.allOrganizations')}
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="checklistTemplateOwnerScope"
                      value="organization"
                      data-testid="checklist-template-owner-org"
                      checked={formOwnerScope === 'organization'}
                      onChange={() => setFormOwnerScope('organization')}
                    />
                    {t('templates.thisOrganizationOnly')}
                  </label>
                  <p className="text-xs text-muted-foreground">{t('templates.partnerWideHint')}</p>
                </fieldset>
              )}

              {formError && (
                <div
                  className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                  data-testid="checklist-template-form-error"
                >
                  {formError}
                </div>
              )}

              <div className="flex justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={requestClose}
                  className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground hover:text-foreground"
                >
                  {t('templates.cancel')}
                </button>
                <button
                  type="submit"
                  data-testid="checklist-template-submit"
                  disabled={submitting || !formName.trim()}
                  className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
                >
                  {t('templates.save')}
                </button>
              </div>
            </form>
      </Dialog>
      {discardDialog}
      {itemDiscardDialog}

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => { if (!submitting) setDeleting(null); }}
        onConfirm={() => { if (deleting) void handleDelete(deleting); }}
        title={t('templates.deleteTitle')}
        message={t('templates.deleteMessage', { name: deleting?.name })}
        confirmLabel={t('templates.delete')}
        isLoading={submitting}
        confirmTestId="checklist-template-delete-confirm"
        dialogTestId="checklist-template-delete-dialog"
      />
      <ConfirmDialog
        open={deletingItem !== null}
        onClose={() => { if (!itemSubmitting) setDeletingItem(null); }}
        onConfirm={() => { if (deletingItem) void handleRemoveItem(deletingItem.tpl, deletingItem.item); }}
        title={t('deleteConfirm.title')}
        message={t('templates.deleteStepMessage', { step: deletingItem?.item.label, template: deletingItem?.tpl.name })}
        confirmLabel={t('actions.delete')}
        isLoading={itemSubmitting}
        confirmTestId="checklist-template-item-delete-confirm"
        dialogTestId="checklist-template-item-delete-dialog"
      />
    </div>
  );
}
