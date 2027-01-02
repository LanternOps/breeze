import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Plus, Pencil, Trash2, LayoutTemplate } from 'lucide-react';
import { PortalVisibilityBadge } from '../deliverables/PortalVisibilityBadge';
import {
  MANAGED_EVIDENCE_REPORT_TYPES,
  defaultPortalVisibleForCadence,
  type ManagedEvidenceReportType,
} from '@breeze/shared';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useDefaultOwnerScope, type OwnerScope } from '../../hooks/useDefaultOwnerScope';
import {
  addTemplateItem,
  createTemplateSet,
  deleteTemplateSet,
  listTemplateSets,
  removeTemplateItem,
  updateTemplateItem,
  updateTemplateSet,
  type TemplateItem,
  type TemplateSet,
} from '../../lib/api/deliverableTemplates';
import { listChecklistTemplates, type ChecklistTemplate } from '../../lib/api/ticketChecklistTemplates';
import type { DeliverableCadence, DeliverableCompletionMode } from '../../lib/api/serviceDeliverables';
import { ActionError, handleActionError } from '../../lib/runAction';
import { runClientAction } from '../../lib/runClientAction';
import { usePermissions } from '../../lib/permissions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { PageHeader } from '../shared/PageHeader';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { UnsavedFormsContext, useUnsavedForm, useUnsavedForms } from './unsavedForms';
import { useDiscardGuard } from './useDiscardGuard';
import { OwnerOrgName } from './OrgName';
import { SortedList } from './SortedList';

type SetModalMode = 'closed' | 'create' | 'edit';

interface LoadFailure {
  failed: LoadError;
}

const CADENCES: readonly DeliverableCadence[] = ['monthly', 'quarterly', 'semiannual', 'annual', 'one_time'];
const COMPLETION_MODES: readonly DeliverableCompletionMode[] = ['explicit', 'on_ticket_resolve'];

interface ItemFormState {
  name: string;
  cadence: DeliverableCadence;
  leadDays: string;
  graceDays: string;
  artifactRequired: boolean;
  completionMode: DeliverableCompletionMode;
  autoEvidenceReportType: ManagedEvidenceReportType | null;
  /** #5808 W03 — internal runbook prose. Never shown to the customer. */
  instructions: string;
  /** #5808 W03 — a pointer to a checklist template. '' means none. */
  checklistTemplateId: string;
  /** #9315 — copied onto the deliverable on apply. */
  portalVisible: boolean;
  /** #9315 — until the toggle is touched it follows the cadence default.
   *  Editing an existing item starts touched: the stored value is a choice. */
  portalTouched: boolean;
}

function blankItemForm(): ItemFormState {
  return {
    name: '',
    cadence: 'monthly',
    leadDays: '7',
    graceDays: '14',
    artifactRequired: true,
    completionMode: 'on_ticket_resolve',
    autoEvidenceReportType: null,
    instructions: '',
    checklistTemplateId: '',
    portalVisible: defaultPortalVisibleForCadence('monthly'),
    portalTouched: false,
  };
}

function itemFormFrom(item: TemplateItem): ItemFormState {
  return {
    name: item.name,
    cadence: item.cadence,
    leadDays: String(item.leadDays),
    graceDays: String(item.graceDays),
    artifactRequired: item.artifactRequired,
    completionMode: item.completionMode,
    autoEvidenceReportType: item.autoEvidenceReportType,
    instructions: item.instructions ?? '',
    checklistTemplateId: item.checklistTemplateId ?? '',
    portalVisible: item.portalVisible,
    portalTouched: true,
  };
}

/**
 * #5808 W03 — the checklist-template options offered for a given set's items.
 * A partner-wide set (`orgId === null`) may point ONLY at a partner-wide
 * checklist template: offering an org-owned one would offer a choice the API
 * refuses with a 404 (the owner-axis rule in
 * `services/checklistTemplateReference.ts`). An org-owned set may point at
 * either its own org's templates or a partner-wide one.
 */
function checklistTemplateOptionsFor(set: TemplateSet, all: ChecklistTemplate[]): ChecklistTemplate[] {
  return set.orgId === null
    ? all.filter((tpl) => tpl.orgId === null)
    : all.filter((tpl) => tpl.orgId === set.orgId || tpl.orgId === null);
}

/** What the API takes for lead and grace days. */
const validDays = (value: string) => /^\d+$/.test(value.trim()) && Number(value) <= 365;

/** Tells the page's guard about text that is not saved. */
function UnsavedText({ dirty }: { dirty: boolean }) {
  useUnsavedForm(dirty);
  return null;
}

const inputClass = 'h-9 w-full rounded-md border bg-background px-2 py-1.5 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';
const labelClass = 'block text-xs font-medium text-muted-foreground';

/**
 * Partner-wide (or org-owned) deliverable template sets, authored once and
 * applied to any customer (feature #5573 W05, spec §9). Ownership follows the
 * CLAUDE.md "Partner-Wide First" playbook — same selector, same badge, same
 * capability gate as CustomFieldsPage.tsx (#2135 step 6), adapted to the
 * single `ownerScope` field this schema uses instead of a dual orgId/partnerId
 * key. Every mutation goes through runClientAction so a failure is always
 * shown to the user (CLAUDE.md "Web Mutation Handlers").
 */
export default function DeliverableTemplatesPage() {
  const { t } = useTranslation('deliverables');
  const { t: tReports } = useTranslation('reports');
  const uid = useId();

  const [sets, setSets] = useState<TemplateSet[] | LoadFailure | null>(null);
  // #5808 W03 — the full set of ACTIVE checklist templates this partner-scoped
  // actor can see, filtered per-set (see checklistTemplateOptionsFor) when the
  // item form renders. A failed load just leaves the picker showing only
  // "None" — it is a picker convenience, not a mutation, so no toast.
  const [checklistTemplates, setChecklistTemplates] = useState<ChecklistTemplate[]>([]);

  const { isPartnerScope, defaultOwnerScope } = useDefaultOwnerScope();
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const showOwnerScope = isPartnerScope && canManagePartnerWide;

  // Set create/edit/delete modal state.
  const [modalMode, setModalMode] = useState<SetModalMode>('closed');
  const [selectedSet, setSelectedSet] = useState<TemplateSet | null>(null);
  const [formName, setFormName] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formOwnerScope, setFormOwnerScope] = useState<OwnerScope>(defaultOwnerScope);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Inline item add/edit state, one at a time, scoped to a set.
  const [itemEditor, setItemEditor] = useState<{ setId: string; item: TemplateItem | null } | null>(null);
  const [itemForm, setItemForm] = useState<ItemFormState>(blankItemForm());
  const [itemSubmitting, setItemSubmitting] = useState(false);
  const [itemError, setItemError] = useState<string | null>(null);
  // Set by a refused save; the message goes once the number is right.
  const [daysChecked, setDaysChecked] = useState(false);
  const leadDaysRef = useRef<HTMLInputElement>(null);
  const graceDaysRef = useRef<HTMLInputElement>(null);
  const [setToDelete, setSetToDelete] = useState<TemplateSet | null>(null);
  const [itemToRemove, setItemToRemove] = useState<{ set: TemplateSet; item: TemplateItem } | null>(null);

  const { can } = usePermissions();
  const canWrite = can('contracts', 'write');
  const canMutateSet = (set: TemplateSet) => canWrite && (set.orgId !== null || canManagePartnerWide);

  const load = useCallback(async () => {
    try {
      const rows = await listTemplateSets(fetchWithAuth);
      setSets(rows);
    } catch (err) {
      console.error('[DeliverableTemplatesPage] failed to load template sets', err);
      const failed = loadErrorFromThrown(err);
      if (failed) setSets({ failed });
    }
  }, []);

  const retryLoad = () => {
    setSets(null);
    void load();
  };

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    void listChecklistTemplates(fetchWithAuth)
      .then((rows) => {
        if (!cancelled) setChecklistTemplates(rows.filter((tpl) => tpl.isActive));
      })
      .catch((err) => {
        console.error('[DeliverableTemplatesPage] failed to load checklist templates', err);
        if (!cancelled) setChecklistTemplates([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const resetSetForm = () => {
    setFormName('');
    setFormDescription('');
    setFormError(null);
  };

  const openCreate = () => {
    resetSetForm();
    setSelectedSet(null);
    setFormOwnerScope(defaultOwnerScope);
    setModalMode('create');
  };

  const openEdit = (set: TemplateSet) => {
    setSelectedSet(set);
    setFormName(set.name);
    setFormDescription(set.description ?? '');
    setFormError(null);
    setModalMode('edit');
  };

  const closeModal = () => {
    setModalMode('closed');
    setSelectedSet(null);
    resetSetForm();
  };

  const handleSetSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = formName.trim();
    if (!trimmedName) return;

    setSubmitting(true);
    setFormError(null);
    try {
      const description = formDescription.trim() ? formDescription.trim() : null;
      if (modalMode === 'edit' && selectedSet) {
        const saved = await runClientAction(
          () => updateTemplateSet(fetchWithAuth, selectedSet.id, { name: trimmedName, description }),
          { errorFallback: t('templates.errors.saveFailed'), successMessage: t('templates.toast.setSaved') },
        );
        setSets((prev) => (Array.isArray(prev) ? prev.map((s) => (s.id === saved.id ? saved : s)) : prev));
      } else {
        // Exactly one ownership key, mirroring CustomFieldsPage.tsx (#2135
        // step 6): the selector's choice when the actor may manage
        // partner-wide state, otherwise always this organization. currentOrgId
        // can be null during the org-context unresolved/loading window; omit
        // orgId entirely rather than send a literal null, which the schema
        // (`orgId` is `.optional()`, not `.nullable()`) would reject.
        const ownerScope: OwnerScope = showOwnerScope && formOwnerScope === 'partner' ? 'partner' : 'organization';
        const orgId = ownerScope === 'organization' && currentOrgId ? currentOrgId : undefined;
        const created = await runClientAction(
          () =>
            createTemplateSet(fetchWithAuth, {
              ownerScope,
              ...(orgId ? { orgId } : {}),
              name: trimmedName,
              description,
              items: [],
            }),
          { errorFallback: t('templates.errors.saveFailed'), successMessage: t('templates.toast.setSaved') },
        );
        setSets((prev) => (Array.isArray(prev) ? [...prev, created] : [created]));
      }
      closeModal();
    } catch (err) {
      if (err instanceof ActionError && err.status === 409 && err.code === 'DUPLICATE_TEMPLATE_SET_NAME') {
        setFormError(t('templates.errors.duplicateSetName'));
        return;
      }
      if (err instanceof ActionError && err.status === 403 && err.code === 'PARTNER_WIDE_WRITE_DENIED') {
        setFormError(t('templates.errors.partnerWideDenied'));
        return;
      }
      if (err instanceof ActionError && err.status !== 401) setFormError(err.message);
      handleActionError(err, t('templates.errors.saveFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (set: TemplateSet) => {
    setSubmitting(true);
    try {
      await runClientAction(() => deleteTemplateSet(fetchWithAuth, set.id), {
        errorFallback: t('templates.errors.deleteFailed'),
        successMessage: t('templates.toast.setDeleted'),
      });
      setSets((prev) => (Array.isArray(prev) ? prev.filter((s) => s.id !== set.id) : prev));
      if (itemEditor?.setId === set.id) closeItemEditor();
      setSetToDelete(null);
    } catch (err) {
      handleActionError(err, t('templates.errors.deleteFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  // ---- Item management --------------------------------------------------

  // One editor at a time: opening another one drops what was typed, so it asks.
  const nextEditor = useRef<{ setId: string; item: TemplateItem | null } | null>(null);
  const openEditor = (next: { setId: string; item: TemplateItem | null } | null) => {
    nextEditor.current = next;
    requestItemClose();
  };
  const itemOpened = itemEditor?.item ? itemFormFrom(itemEditor.item) : blankItemForm();
  const itemDirty = itemEditor !== null
    && (Object.keys(itemOpened) as Array<keyof ItemFormState>).some((key) => key !== 'portalTouched' && itemForm[key] !== itemOpened[key]);
  const { requestClose: requestItemClose, discardDialog: itemDiscardDialog } = useDiscardGuard({
    dirty: itemDirty,
    busy: itemSubmitting,
    onClose: () => {
      const next = nextEditor.current;
      setItemEditor(next);
      setItemForm(next?.item ? itemFormFrom(next.item) : blankItemForm());
      setItemError(null);
      setDaysChecked(false);
    },
  });
  const setDirty = modalMode !== 'closed'
    && (formName !== (selectedSet?.name ?? '') || formDescription !== (selectedSet?.description ?? ''));
  const { requestClose: requestSetClose, discardDialog: setDiscardDialog } = useDiscardGuard({
    dirty: setDirty,
    busy: submitting,
    onClose: closeModal,
  });
  const { register } = useUnsavedForms();

  const closeItemEditor = () => {
    setItemEditor(null);
    setItemError(null);
    setDaysChecked(false);
  };

  const applyItemToSets = (setId: string, item: TemplateItem, remove = false) => {
    setSets((prev) => {
      if (!Array.isArray(prev)) return prev;
      return prev.map((s) => {
        if (s.id !== setId) return s;
        const items = remove
          ? s.items.filter((i) => i.id !== item.id)
          : s.items.some((i) => i.id === item.id)
            ? s.items.map((i) => (i.id === item.id ? item : i))
            : [...s.items, item];
        return { ...s, items };
      });
    });
  };

  const handleItemSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!itemEditor) return;
    const trimmedName = itemForm.name.trim();
    if (!trimmedName) return;
    if (!validDays(itemForm.leadDays) || !validDays(itemForm.graceDays)) {
      setDaysChecked(true);
      (validDays(itemForm.leadDays) ? graceDaysRef : leadDaysRef).current?.focus();
      return;
    }

    setItemSubmitting(true);
    setItemError(null);
    try {
      // `sortOrder` has a server-side default, but z.infer reflects the
      // OUTPUT type (default applied) for the create schema, so it is
      // required on `CreateTemplateItemInput` even though callers may omit it
      // at runtime. Preserve the existing item's position on edit; append new
      // items to the end of the target set's current list.
      const targetSet = Array.isArray(sets) ? sets.find((s) => s.id === itemEditor.setId) : undefined;
      const sortOrder = itemEditor.item?.sortOrder ?? targetSet?.items.length ?? 0;
      const common = {
        name: trimmedName,
        cadence: itemForm.cadence,
        leadDays: Number(itemForm.leadDays),
        graceDays: Number(itemForm.graceDays),
        artifactRequired: itemForm.artifactRequired,
        completionMode: itemForm.completionMode,
        instructions: itemForm.instructions.trim() || null,
        checklistTemplateId: itemForm.checklistTemplateId || null,
        sortOrder,
        autoEvidenceReportType: itemForm.autoEvidenceReportType,
        portalVisible: itemForm.portalVisible,
      };
      const saved = itemEditor.item
        ? await runClientAction(
            () => updateTemplateItem(fetchWithAuth, itemEditor.setId, itemEditor.item!.id, common),
            { errorFallback: t('templates.errors.itemSaveFailed'), successMessage: t('templates.toast.itemSaved') },
          )
        : await runClientAction(() => addTemplateItem(fetchWithAuth, itemEditor.setId, common), {
            errorFallback: t('templates.errors.itemSaveFailed'),
            successMessage: t('templates.toast.itemSaved'),
          });
      applyItemToSets(itemEditor.setId, saved);
      closeItemEditor();
    } catch (err) {
      if (err instanceof ActionError && err.status === 409 && err.code === 'DUPLICATE_TEMPLATE_ITEM_NAME') {
        setItemError(t('templates.errors.duplicateItemName'));
        return;
      }
      if (err instanceof ActionError && err.status !== 401) setItemError(err.message);
      handleActionError(err, t('templates.errors.itemSaveFailed'));
    } finally {
      setItemSubmitting(false);
    }
  };

  const handleRemoveItem = async (setId: string, item: TemplateItem) => {
    setSubmitting(true);
    try {
      await runClientAction(() => removeTemplateItem(fetchWithAuth, setId, item.id), {
        errorFallback: t('templates.errors.itemDeleteFailed'),
        successMessage: t('templates.toast.itemDeleted'),
      });
      applyItemToSets(setId, item, true);
      if (itemEditor?.item?.id === item.id) closeItemEditor();
      setItemToRemove(null);
    } catch (err) {
      handleActionError(err, t('templates.errors.itemDeleteFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const daysError = (field: 'lead' | 'grace', value: string, setId: string) =>
    daysChecked && !validDays(value) ? `${uid}-item-${field}-error-${setId}` : undefined;

  return (
    <div className="space-y-6" data-testid="deliverable-templates-page">
      <UnsavedFormsContext.Provider value={register}>
        <UnsavedText dirty={itemDirty || setDirty} />
      </UnsavedFormsContext.Provider>
      <PageHeader
        title={t('templates.pageTitle')}
        description={t('templates.pageDescription')}
        actions={Array.isArray(sets) && canWrite ? (
          <button
            type="button"
            data-testid="deliverable-template-add"
            onClick={openCreate}
            className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Plus className="h-4 w-4" />
            {t('templates.actions.newSet')}
          </button>
        ) : undefined}
      />

      <StateRegion label={t('templates.pageTitle')}>
      {sets === null ? (
        <LoadingState layout="rows" testId="deliverable-templates-loading" />
      ) : !Array.isArray(sets) ? (
        <LoadErrorState error={sets.failed} onRetry={retryLoad} title={t('templates.errors.loadFailed')} testId="deliverable-templates-error" />
      ) : sets.length === 0 ? (
        <div className="rounded-lg border bg-card p-8 text-center">
          <LayoutTemplate className="mx-auto h-12 w-12 text-muted-foreground" />
          <p className="mt-4 text-sm text-muted-foreground">{t('templates.empty')}</p>
        </div>
      ) : (
        <SortedList rows={sets} testId="deliverable-templates" valueOf={{ name: (row) => row.name }} labels={{ name: t('common:labels.name') }}>
        {(rows) => <div className="space-y-4">
          {rows.map((set) => (
            <div key={set.id} className="rounded-lg border bg-card" data-testid={`deliverable-template-set-${set.id}`}>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
                <div className="min-w-0 break-words font-medium">
                  {set.name}{' '}
                  <OwnerOrgName orgId={set.orgId} testId={`deliverable-template-org-${set.id}`} />
                  {set.orgId === null && (
                    <span
                      data-testid="deliverable-template-all-orgs-badge"
                      className="ml-2 rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary"
                    >
                      {t('templates.allOrganizations')}
                    </span>
                  )}
                  {set.description && <p className="text-xs font-normal text-muted-foreground">{set.description}</p>}
                </div>
                {canMutateSet(set) && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      data-testid="deliverable-template-edit"
                      onClick={() => openEdit(set)}
                      className="inline-flex h-8 w-8 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                      title={t('templates.actions.edit')}
                    >
                      <Pencil className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      data-testid="deliverable-template-delete"
                      onClick={() => setSetToDelete(set)}
                      className="inline-flex h-8 w-8 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-destructive"
                      title={t('templates.actions.delete')}
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                )}
              </div>

              <div className="divide-y">
                {set.items.map((item) => (
                  <div key={item.id} className="flex items-center justify-between gap-3 px-4 py-2 text-sm" data-testid={`deliverable-template-item-${item.id}`}>
                    <div className="min-w-0 break-words">
                      <span className="font-medium">{item.name}</span>
                      <span className="ml-2 inline-block text-xs text-muted-foreground">
                        {t(/* i18n-dynamic */ `cadence.${item.cadence}`)}
                      </span>
                      <span className="ml-2">
                        <PortalVisibilityBadge visible={item.portalVisible} testId={`deliverable-template-item-portal-${item.id}`} />
                      </span>
                    </div>
                    {canMutateSet(set) && (
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => openEditor({ setId: set.id, item })}
                        className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                        title={t('templates.actions.edit')}
                        data-testid={`deliverable-template-item-edit-${item.id}`}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setItemToRemove({ set, item })}
                        className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-destructive"
                        title={t('templates.actions.delete')}
                        data-testid={`deliverable-template-item-remove-${item.id}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    )}
                  </div>
                ))}

                {itemEditor?.setId === set.id ? (
                  <form noValidate onSubmit={(e) => void handleItemSubmit(e)} className="space-y-2 px-4 py-3" data-testid="deliverable-template-item-form">
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div>
                        <label htmlFor={`${uid}-item-name-${set.id}`} className={labelClass}>{t('templates.form.itemName')}</label>
                        <input
                          id={`${uid}-item-name-${set.id}`}
                          data-testid="deliverable-template-item-name"
                          className={inputClass}
                          value={itemForm.name}
                          onChange={(e) => setItemForm((f) => ({ ...f, name: e.target.value }))}
                          maxLength={200}
                        />
                      </div>
                      <div>
                        <label htmlFor={`${uid}-item-cadence-${set.id}`} className={labelClass}>{t('templates.form.cadence')}</label>
                        <select
                          id={`${uid}-item-cadence-${set.id}`}
                          data-testid="deliverable-template-item-cadence"
                          className={inputClass}
                          value={itemForm.cadence}
                          onChange={(e) => {
                            const cadence = e.target.value as DeliverableCadence;
                            setItemForm((f) => ({
                              ...f,
                              cadence,
                              ...(f.portalTouched ? {} : { portalVisible: defaultPortalVisibleForCadence(cadence) }),
                            }));
                          }}
                        >
                          {CADENCES.map((c) => (
                            <option key={c} value={c}>{t(/* i18n-dynamic */ `cadence.${c}`)}</option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label htmlFor={`${uid}-item-lead-${set.id}`} className={labelClass}>{t('templates.form.leadDays')}</label>
                        <input
                          id={`${uid}-item-lead-${set.id}`}
                          type="number"
                          min={0}
                          max={365}
                          className={inputClass}
                          data-testid="deliverable-template-item-lead-days"
                          ref={leadDaysRef}
                          aria-invalid={!!daysError('lead', itemForm.leadDays, set.id)}
                          aria-describedby={daysError('lead', itemForm.leadDays, set.id)}
                          value={itemForm.leadDays}
                          onChange={(e) => setItemForm((f) => ({ ...f, leadDays: e.target.value }))}
                        />
                        {daysError('lead', itemForm.leadDays, set.id) && (
                          <p id={daysError('lead', itemForm.leadDays, set.id)} className="mt-1 text-xs text-destructive">
                            {t('templates.errors.daysRange')}
                          </p>
                        )}
                      </div>
                      <div>
                        <label htmlFor={`${uid}-item-grace-${set.id}`} className={labelClass}>{t('templates.form.graceDays')}</label>
                        <input
                          id={`${uid}-item-grace-${set.id}`}
                          type="number"
                          min={0}
                          max={365}
                          className={inputClass}
                          data-testid="deliverable-template-item-grace-days"
                          ref={graceDaysRef}
                          aria-invalid={!!daysError('grace', itemForm.graceDays, set.id)}
                          aria-describedby={daysError('grace', itemForm.graceDays, set.id)}
                          value={itemForm.graceDays}
                          onChange={(e) => setItemForm((f) => ({ ...f, graceDays: e.target.value }))}
                        />
                        {daysError('grace', itemForm.graceDays, set.id) && (
                          <p id={daysError('grace', itemForm.graceDays, set.id)} className="mt-1 text-xs text-destructive">
                            {t('templates.errors.daysRange')}
                          </p>
                        )}
                      </div>
                      <div>
                        <label htmlFor={`${uid}-item-mode-${set.id}`} className={labelClass}>{t('templates.form.completionMode')}</label>
                        <select
                          id={`${uid}-item-mode-${set.id}`}
                          className={inputClass}
                          data-testid="deliverable-template-item-completion-mode"
                          value={itemForm.completionMode}
                          onChange={(e) => setItemForm((f) => ({ ...f, completionMode: e.target.value as DeliverableCompletionMode }))}
                        >
                          {COMPLETION_MODES.map((m) => (
                            <option key={m} value={m}>{t(/* i18n-dynamic */ `form.completionMode.${m}`)}</option>
                          ))}
                        </select>
                      </div>
                      <label className="mt-5 flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={itemForm.artifactRequired}
                          data-testid="deliverable-template-item-artifact-required"
                          onChange={(e) => setItemForm((f) => ({ ...f, artifactRequired: e.target.checked }))}
                        />
                        {t('form.artifactRequired')}
                      </label>
                      <label className="mt-5 flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={itemForm.portalVisible}
                          onChange={(e) => setItemForm((f) => ({ ...f, portalVisible: e.target.checked, portalTouched: true }))}
                          data-testid="deliverable-template-item-portal-visible"
                        />
                        {t('form.portalVisible')}
                      </label>
                      <div>
                        <label htmlFor={`${uid}-item-auto-evidence-${set.id}`} className={labelClass}>
                          {t('templates.form.autoEvidenceReportType')}
                        </label>
                        <select
                          id={`${uid}-item-auto-evidence-${set.id}`}
                          data-testid="deliverable-template-item-auto-evidence"
                          className={inputClass}
                          value={itemForm.autoEvidenceReportType ?? ''}
                          onChange={(e) =>
                            setItemForm((f) => ({
                              ...f,
                              autoEvidenceReportType: (e.target.value || null) as ManagedEvidenceReportType | null,
                            }))
                          }
                        >
                          <option value="">{t('form.autoEvidenceNone')}</option>
                          {MANAGED_EVIDENCE_REPORT_TYPES.map((type) => (
                            <option key={type} value={type}>
                              {tReports(/* i18n-dynamic */ `reports.reportsList.reportTypes.${type}`)}
                            </option>
                          ))}
                        </select>
                        <p className="mt-1 text-xs text-muted-foreground">{t('form.autoEvidenceHelp')}</p>
                        {/* Widening cast: the tuple is a literal type, so
                            `.length === 0` is a ts(2367) error once it has
                            members (non-empty from #5784 W02 on). The empty
                            state still has to render if every type is ever
                            retired. */}
                        {(MANAGED_EVIDENCE_REPORT_TYPES as readonly string[]).length === 0 && (
                          <p
                            className="mt-1 text-xs text-muted-foreground"
                            data-testid="deliverable-template-item-auto-evidence-empty"
                          >
                            {t('form.autoEvidenceEmpty')}
                          </p>
                        )}
                      </div>
                    </div>
                    <div>
                      <label htmlFor={`${uid}-item-instructions-${set.id}`} className={labelClass}>{t('form.instructions')}</label>
                      <textarea
                        id={`${uid}-item-instructions-${set.id}`}
                        data-testid="deliverable-template-item-instructions"
                        className={inputClass}
                        rows={3}
                        value={itemForm.instructions}
                        onChange={(e) => setItemForm((f) => ({ ...f, instructions: e.target.value }))}
                        maxLength={10000}
                      />
                      <p className="mt-1 text-xs text-muted-foreground">{t('form.instructionsHint')}</p>
                    </div>
                    <div>
                      <label htmlFor={`${uid}-item-checklist-${set.id}`} className={labelClass}>{t('form.checklistTemplate')}</label>
                      <select
                        id={`${uid}-item-checklist-${set.id}`}
                        data-testid="deliverable-template-item-checklist-template"
                        className={inputClass}
                        value={itemForm.checklistTemplateId}
                        onChange={(e) => setItemForm((f) => ({ ...f, checklistTemplateId: e.target.value }))}
                      >
                        <option value="">{t('form.checklistTemplateNone')}</option>
                        {checklistTemplateOptionsFor(set, checklistTemplates).map((tpl) => (
                          <option key={tpl.id} value={tpl.id}>
                            {tpl.orgId === null ? `${tpl.name} — ${t('form.checklistTemplateAllOrgs')}` : tpl.name}
                          </option>
                        ))}
                      </select>
                      <a
                        href="/settings/ticket-checklist-templates"
                        className="mt-1 inline-block text-xs text-muted-foreground underline hover:text-foreground"
                      >
                        {t('form.checklistTemplateManage')}
                      </a>
                    </div>
                    {itemError && (
                      <p className="text-sm text-destructive" role="alert" data-testid="deliverable-template-item-error">
                        {itemError}
                      </p>
                    )}
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => openEditor(null)}
                        disabled={itemSubmitting}
                        className="h-8 rounded-md border px-3 text-xs font-medium hover:bg-muted disabled:opacity-50"
                      >
                        {t('templates.actions.cancel')}
                      </button>
                      <button
                        type="submit"
                        data-testid="deliverable-template-item-submit"
                        disabled={itemSubmitting || !itemForm.name.trim()}
                        className="h-8 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                      >
                        {t('templates.actions.save')}
                      </button>
                    </div>
                  </form>
                ) : canMutateSet(set) && (
                  <div className="px-4 py-2">
                    <button
                      type="button"
                      data-testid="deliverable-template-item-add"
                      onClick={() => openEditor({ setId: set.id, item: null })}
                      className="inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-xs font-medium hover:bg-muted"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      {t('templates.actions.addItem')}
                    </button>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>}
        </SortedList>
      )}
      </StateRegion>

      {/* Create/Edit set modal */}
      {modalMode !== 'closed' && (
        <Dialog
          open
          onClose={requestSetClose}
          title={modalMode === 'create' ? t('templates.actions.newSet') : t('templates.actions.editSet')}
          maxWidth="lg"
          className="p-6"
        >
            <h2 className="text-lg font-semibold">
              {modalMode === 'create' ? t('templates.actions.newSet') : t('templates.actions.editSet')}
            </h2>

            <form onSubmit={(e) => void handleSetSubmit(e)} className="mt-4 space-y-4">
              <div>
                <label htmlFor={`${uid}-set-name`} className={labelClass}>{t('templates.form.name')}</label>
                <input
                  id={`${uid}-set-name`}
                  data-testid="deliverable-template-name"
                  className={inputClass}
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  maxLength={200}
                />
              </div>
              <div>
                <label htmlFor={`${uid}-set-description`} className={labelClass}>{t('templates.form.description')}</label>
                <textarea
                  id={`${uid}-set-description`}
                  data-testid="deliverable-template-description"
                  className={inputClass}
                  rows={2}
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  maxLength={2000}
                />
              </div>

              {modalMode === 'create' && showOwnerScope && (
                <fieldset className="space-y-2 rounded-md border p-3" data-testid="deliverable-template-owner">
                  <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">
                    {t('templates.ownerScope.legend')}
                  </legend>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="templateOwnerScope"
                      value="partner"
                      data-testid="deliverable-template-owner-partner"
                      checked={formOwnerScope === 'partner'}
                      onChange={() => setFormOwnerScope('partner')}
                    />
                    {t('templates.ownerScope.allOrganizations')}
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="templateOwnerScope"
                      value="organization"
                      data-testid="deliverable-template-owner-org"
                      checked={formOwnerScope === 'organization'}
                      onChange={() => setFormOwnerScope('organization')}
                    />
                    {t('templates.ownerScope.thisOrganizationOnly')}
                  </label>
                </fieldset>
              )}

              {formError && (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive" data-testid="deliverable-template-form-error">
                  {formError}
                </div>
              )}

              <div className="flex justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={requestSetClose}
                  className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground hover:text-foreground"
                >
                  {t('templates.actions.cancel')}
                </button>
                <button
                  type="submit"
                  data-testid="deliverable-template-submit"
                  disabled={submitting || !formName.trim()}
                  className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  {t('templates.actions.save')}
                </button>
              </div>
            </form>
        </Dialog>
      )}
      {setDiscardDialog}
      {itemDiscardDialog}

      <ConfirmDialog
        open={setToDelete !== null}
        onClose={() => { if (!submitting) setSetToDelete(null); }}
        onConfirm={() => { if (setToDelete) void handleDelete(setToDelete); }}
        title={t('templates.deleteSet.title', { name: setToDelete?.name })}
        message={t('templates.deleteSet.message', { count: setToDelete?.items.length ?? 0 })}
        confirmLabel={t('templates.actions.delete')}
        isLoading={submitting}
        confirmTestId="deliverable-template-delete-confirm"
      />
      <ConfirmDialog
        open={itemToRemove !== null}
        onClose={() => { if (!submitting) setItemToRemove(null); }}
        onConfirm={() => { if (itemToRemove) void handleRemoveItem(itemToRemove.set.id, itemToRemove.item); }}
        title={t('templates.removeItem.title', { name: itemToRemove?.item.name })}
        message={t('templates.removeItem.message', { set: itemToRemove?.set.name })}
        confirmLabel={t('templates.removeItem.confirm')}
        isLoading={submitting}
        confirmTestId="deliverable-template-item-remove-confirm"
      />
    </div>
  );
}
