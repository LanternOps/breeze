import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { useIsOrganizationScope } from '../../lib/partnerOnlyFeatures';
import { handleActionError } from '../../lib/runAction';
import { useTicketMessageText } from './ticketActionContext';
import { runClientAction } from '../../lib/runClientAction';
import { watchOutcome } from '../../lib/billingWrite';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { useReadOnReturn } from '../../hooks/useReadOnReturn';
import { useListFocus } from '../shared/list/useListFocus';
import {
  addChecklistItem,
  applyChecklistTemplate,
  deleteChecklistItem,
  listChecklist,
  patchChecklistItem,
  reorderChecklist,
  saveChecklistAsTemplate,
  type ChecklistItem,
} from '../../lib/api/ticketChecklist';
import {
  listChecklistTemplates,
  type ChecklistTemplate,
} from '../../lib/api/ticketChecklistTemplates';

interface Props {
  ticketId: string;
  /** `compact` (e.g. the right rail) is tick-and-read-only: no add, reorder or
   *  delete — only the `full` main-column card manages the checklist. */
  mode?: 'full' | 'compact';
  /** Fired after the initial load and after every successful mutation, so a
   *  host (TicketWorkbench's resolve/close confirm gate) can react to the
   *  counts without re-fetching itself.
   *
   *  `known` is false when the checklist could not be loaded. It exists because
   *  a failed load leaves `done`/`total` at 0/0, which is byte-identical to a
   *  ticket that genuinely has no checklist — and a host gating a safety prompt
   *  on those counts would then silently skip it at exactly the moment it is
   *  least safe to. Hosts must fail CLOSED on `known: false`. */
  onCountsChange?: (counts: { done: number; total: number; known: boolean }) => void;
  /** Offer "all organizations" when saving the steps as a template (#9180). The
   *  host decides (partner scope + canManagePartnerWide); the server re-checks. */
  canSavePartnerWide?: boolean;
  /** Merged (tombstone) ticket: every write is refused with 409 TICKET_MERGED,
   *  so render the steps read-only (#10025). Implies the `compact` hide-set and
   *  additionally disables ticking and editing. */
  readOnly?: boolean;
}

const FRIENDLY: Record<string, string> = {
  CHECKLIST_TICK_REQUIRES_USER: 'errors.tickRequiresUser',
  CHECKLIST_OPERATOR_STEP_WAITING: 'errors.operatorStepWaiting',
};

/** A control that waits keeps its place and the focus: `aria-disabled`, and its handler does nothing. */
const WAITS = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

export default function TicketChecklistCard({ ticketId, mode = 'full', onCountsChange, canSavePartnerWide = false, readOnly = false }: Props) {
  const { t } = useTranslation('checklists');
  const messageText = useTicketMessageText();
  const [items, setItems] = useState<ChecklistItem[]>([]);
  // Checklists are partner-only on the API; an organization-scope token would
  // only collect 403s (#13578), so the card makes no request and renders nothing.
  const orgScope = useIsOrganizationScope();
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  // Set by "Add checklist" on a ticket without one (#14412).
  const [started, setStarted] = useState(false);
  const [newLabel, setNewLabel] = useState('');
  const [newDetail, setNewDetail] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ChecklistItem | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editDetail, setEditDetail] = useState('');
  // `null` = not fetched yet. Only ACTIVE templates are kept: an inactive one
  // stays linked where it is already used but must not appear in a picker.
  const [templates, setTemplates] = useState<ChecklistTemplate[] | null>(null);
  const [templatesFailed, setTemplatesFailed] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickedTemplateId, setPickedTemplateId] = useState('');
  const [applyMode, setApplyMode] = useState<'append' | 'replace_unticked'>('append');
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [savePartnerWide, setSavePartnerWide] = useState(false);

  // A step that was deleted hands the focus to the one that takes its place.
  const root = useRef<HTMLDivElement>(null);
  useListFocus(root, t('card.title'));
  // A form that closes gives it back to the button that opened it, unless the
  // person has gone on meanwhile. The button is drawn by the same render.
  const opener = useRef<string | null>(null);
  useLayoutEffect(() => {
    const name = opener.current;
    opener.current = null;
    if (!name || (document.activeElement && document.activeElement !== document.body)) return;
    [...(root.current?.querySelectorAll<HTMLElement>('[data-opener]') ?? [])].find((el) => el.dataset.opener === name)?.focus();
  });
  const addInput = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  // What is on screen when an answer comes late.
  const latestEdit = useRef({ id: editingId, label: editLabel, detail: editDetail });
  useLayoutEffect(() => { latestEdit.current = { id: editingId, label: editLabel, detail: editDetail }; });

  const friendly = useCallback(
    (code: string) => (FRIENDLY[code] ? t(/* i18n-dynamic */ FRIENDLY[code]) : undefined),
    [t],
  );
  // Apply refuses with the same waiting-step code as delete (#6931), but the
  // delete wording ("can't be deleted") would be wrong for a template apply.
  const applyFriendly = useCallback(
    (code: string) =>
      code === 'CHECKLIST_OPERATOR_STEP_WAITING'
        ? t('templates.errors.operatorStepWaiting')
        : friendly(code),
    [t, friendly],
  );

  // An answer for the ticket shown before must not become this one's steps.
  const latestTicketId = useRef(ticketId);
  latestTicketId.current = ticketId;
  /** When this ticket's steps were last read; 0 while they were not. */
  const readAt = useRef(0);
  const refresh = useCallback(async () => {
    if (orgScope || ticketId !== latestTicketId.current) return;
    readAt.current = 0;
    setLoading(true);
    try {
      const summary = await listChecklist(fetchWithAuth, ticketId);
      if (ticketId !== latestTicketId.current) return;
      readAt.current = Date.now();
      setItems(summary.items);
      setLoadFailed(false);
    } catch {
      // A failed load is NOT silently equivalent to an empty checklist here,
      // unlike TicketPartsCard's best-effort refresh. `items` stays [] on
      // failure, so the counts reported below would read 0/0 — indistinguishable
      // from a ticket with no checklist — and TicketWorkbench's resolve/close
      // prompt gates on exactly those counts. Recording the failure is what lets
      // the card show an error instead of unmounting, and lets the host fail
      // CLOSED rather than skipping the prompt on a network blip.
      // The next return to the window reads at once, also when one from before this read was answered meanwhile.
      if (ticketId === latestTicketId.current) { readAt.current = 0; setLoadFailed(true); }
    } finally {
      if (ticketId === latestTicketId.current) setLoading(false);
    }
  }, [ticketId, orgScope]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Read again behind the person's back: not over a change that is being saved
  // or was saved meanwhile, nor where it would take an open form with its text.
  const shown = useRef({ items, busy, saveOpen });
  useLayoutEffect(() => { shown.current = { items, busy, saveOpen }; });
  useReadOnReturn(async () => {
    const before = shown.current;
    if (orgScope || before.busy) return;
    const { items: now } = await listChecklist(fetchWithAuth, ticketId);
    const { items: stillShown, busy: saving, saveOpen: naming } = shown.current;
    if (ticketId !== latestTicketId.current || saving || stillShown !== before.items) return;
    const edited = latestEdit.current.id;
    if ((edited && !now.some((i) => i.id === edited)) || (naming && now.length === 0)) return;
    // As after its last step was deleted here: the card stays, with what is typed in it.
    if (stillShown.length > 0 && now.length === 0) setStarted(true);
    readAt.current = Date.now();
    setItems(now);
    setLoadFailed(false);
  }, readAt);

  // Reset add/edit form state when switching tickets, same as TicketPartsCard.
  useEffect(() => {
    setStarted(false);
    setNewLabel('');
    setNewDetail('');
    setPendingDelete(null);
    setEditingId(null);
    setEditLabel('');
    setEditDetail('');
    setPickerOpen(false);
    setPickedTemplateId('');
    setApplyMode('append');
    setSaveOpen(false);
    setSaveName('');
    setSavePartnerWide(false);
  }, [ticketId]);

  const done = items.filter((i) => i.done).length;
  const total = items.length;
  const compactMode = mode === 'compact' || readOnly;

  /**
   * A failed template fetch is NOT equivalent to "this MSP has no templates".
   * Collapsing the two would make the whole card vanish on an empty checklist
   * after a 401/403/500 — the technician would see nothing where a working
   * peer sees an "Apply template" affordance, with no signal that anything
   * went wrong. That is the same trap `loadFailed` exists to avoid for the
   * checklist itself, so the failure is recorded rather than swallowed.
   */
  const loadTemplates = useCallback(async () => {
    try {
      const rows = await listChecklistTemplates(fetchWithAuth);
      setTemplates(rows.filter((tpl) => tpl.isActive));
      setTemplatesFailed(false);
    } catch (err) {
      // console.error is the only trace this path can leave — the web app has
      // no client-side Sentry.
      console.error('[TicketChecklistCard] failed to load checklist templates', err);
      setTemplates([]);
      setTemplatesFailed(true);
    }
  }, []);

  // An EMPTY checklist must know whether any template exists before it can
  // decide between "render the Apply affordance" and "render nothing", so this
  // one case fetches eagerly. A ticket that already has a checklist stays at
  // one request until the technician actually opens the picker.
  useEffect(() => {
    if (!orgScope && !compactMode && !loading && !loadFailed && total === 0 && templates === null) {
      void loadTemplates();
    }
  }, [orgScope, compactMode, loading, loadFailed, total, templates, loadTemplates]);

  // Held in a ref so a caller passing an inline lambda cannot make this effect
  // re-fire on every render (the parent's own setState would then loop). The
  // effect depends on the COUNTS, never on the callback's identity.
  const onCountsChangeRef = useRef(onCountsChange);
  onCountsChangeRef.current = onCountsChange;

  useEffect(() => {
    if (!loading) onCountsChangeRef.current?.({ done, total, known: !loadFailed });
  }, [loading, done, total, loadFailed]);

  const submitAdd = async () => {
    const label = newLabel.trim();
    if (!label || busy) return;
    setBusy(true);
    try {
      const detail = newDetail.trim();
      const created = await runClientAction(
        () => addChecklistItem(fetchWithAuth, ticketId, { label, ...(detail ? { detail } : {}) }),
        { toastText: messageText(), errorFallback: t('errors.saveFailed') },
      );
      if (ticketId !== latestTicketId.current) return;
      setItems((prev) => [...prev, created]);
      // What was typed while this one was saved is the next step.
      setNewLabel((typed) => (typed.trim() === label ? '' : typed));
      setNewDetail('');
      if (document.activeElement === addButton.current) addInput.current?.focus();
    } catch (err) {
      handleActionError(err, t('errors.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (item: ChecklistItem) => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await runClientAction(
        () => patchChecklistItem(fetchWithAuth, item.id, { done: !item.done }),
        { toastText: messageText(), errorFallback: t('errors.saveFailed'), friendly },
      );
      setItems((prev) => prev.map((i) => (i.id === next.id ? next : i)));
    } catch (err) {
      handleActionError(err, t('errors.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const openEdit = (item: ChecklistItem) => {
    setEditingId(item.id);
    setEditLabel(item.label);
    setEditDetail(item.detail ?? '');
  };

  const cancelEdit = () => {
    opener.current = editingId && `edit-${editingId}`;
    setEditingId(null);
    setEditLabel('');
    setEditDetail('');
  };

  const saveEdit = async () => {
    if (!editingId || busy) return;
    const label = editLabel.trim();
    if (!label) return;
    setBusy(true);
    try {
      const detail = editDetail.trim();
      const next = await runClientAction(
        () => patchChecklistItem(fetchWithAuth, editingId, { label, detail: detail ? detail : null }),
        { toastText: messageText(), errorFallback: t('errors.saveFailed'), friendly },
      );
      setItems((prev) => prev.map((i) => (i.id === next.id ? next : i)));
      // Not when another step is being edited by now, or this one was changed again.
      const now = latestEdit.current;
      if (now.id === editingId && now.label === editLabel && now.detail === editDetail) cancelEdit();
    } catch (err) {
      handleActionError(err, t('errors.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (busy) return;
    setBusy(true);
    const outcome = watchOutcome(messageText());
    try {
      await runClientAction(() => deleteChecklistItem(fetchWithAuth, id), {
        toastText: messageText(),
        errorFallback: t('errors.saveFailed'),
        friendly,
        suppressErrorToast: outcome.suppressErrorToast,
      });
      if (ticketId !== latestTicketId.current) return;
      // The card stays after its last step: the focus is in it.
      setStarted(true);
      setItems((prev) => prev.filter((i) => i.id !== id));
      if (latestEdit.current.id === id) cancelEdit();
    } catch (err) {
      if (outcome.saidNotKnown(t('deleteConfirm.notKnown'))) void refresh();
      else handleActionError(err, t('errors.saveFailed'));
    } finally {
      setBusy(false);
      setPendingDelete((cur) => (cur?.id === id ? null : cur));
    }
  };

  const move = async (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (busy || target < 0 || target >= items.length) return;
    const reordered = [...items];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(target, 0, moved);
    const previous = items;
    setItems(reordered); // optimistic — the whole-list POST below confirms it
    setBusy(true);
    try {
      const summary = await runClientAction(
        () => reorderChecklist(fetchWithAuth, ticketId, reordered.map((i) => i.id)),
        { toastText: messageText(), errorFallback: t('errors.reorderFailed') },
      );
      if (ticketId === latestTicketId.current) setItems(summary.items);
    } catch (err) {
      if (ticketId === latestTicketId.current) setItems(previous);
      handleActionError(err, t('errors.reorderFailed'));
    } finally {
      setBusy(false);
    }
  };

  const openPicker = () => {
    setPickerOpen(true);
    if (templates === null) void loadTemplates();
  };

  const submitApply = async () => {
    if (!pickedTemplateId || busy) return;
    setBusy(true);
    try {
      const summary = await runClientAction(
        () =>
          applyChecklistTemplate(fetchWithAuth, ticketId, {
            templateId: pickedTemplateId,
            mode: applyMode,
          }),
        { toastText: messageText(), errorFallback: t('templates.errors.applyFailed'), friendly: applyFriendly },
      );
      if (ticketId !== latestTicketId.current) return;
      // Refresh from the returned summary rather than re-fetching.
      setItems(summary.items);
      setLoadFailed(false);
      opener.current = 'picker';
      setPickerOpen(false);
      setPickedTemplateId('');
    } catch (err) {
      handleActionError(err, t('templates.errors.applyFailed'));
    } finally {
      setBusy(false);
    }
  };

  const saveFriendly = useCallback(
    (code: string) => (code === 'CHECKLIST_NO_STEPS_TO_SAVE' ? t('templates.errors.noSteps') : undefined),
    [t],
  );

  const submitSaveAsTemplate = async () => {
    const name = saveName.trim();
    if (!name || busy) return;
    setBusy(true);
    try {
      const result = await runClientAction(
        () =>
          saveChecklistAsTemplate(fetchWithAuth, ticketId, {
            name,
            ownerScope: savePartnerWide ? 'partner' : 'organization',
          }),
        {
          toastText: messageText(),
          errorFallback: t('templates.errors.saveAsFailed'),
          friendly: saveFriendly,
          successMessage: (r) => {
            const base = t('templates.saveAs.success', { name: r.template.name });
            return r.skipped.operator + r.skipped.duplicates > 0
              ? `${base} ${t('templates.saveAs.skipped', r.skipped)}`
              : base;
          },
        },
      );
      // The new template becomes pickable without a reload (active by default).
      setTemplates((prev) => (prev === null ? prev : [...prev, result.template]));
      if (ticketId !== latestTicketId.current) return;
      opener.current = 'save';
      setSaveOpen(false);
      setSaveName('');
      setSavePartnerWide(false);
    } catch (err) {
      handleActionError(err, t('templates.errors.saveAsFailed'));
    } finally {
      setBusy(false);
    }
  };

  // A ticket with no checklist gains no card — unless a template exists, in
  // which case the card offers it. Without one, a single quiet "Add checklist"
  // opens the card (#14412). A ticket whose checklist FAILED to load is
  // neither, and must not disappear silently.
  if (orgScope) return null;
  const hasTemplates = Array.isArray(templates) && templates.length > 0;
  // `templatesFailed` keeps the card mounted: "we could not find out" must not
  // render identically to "there are none".
  if (!loading && !loadFailed && total === 0 && (readOnly || (mode === 'full' && !hasTemplates && !templatesFailed && !started))) {
    // Until the templates are known, nothing: the card may be about to show.
    if (readOnly || templates === null) return null;
    return (
      <button
        type="button"
        onClick={() => setStarted(true)}
        className="mt-3 text-xs text-muted-foreground underline hover:text-foreground"
        data-testid="ticket-checklist-start"
      >
        {t('card.start')}
      </button>
    );
  }

  const compact = compactMode;

  if (loadFailed) {
    return (
      <div ref={root} className="mt-3 border-t pt-3" data-testid="ticket-checklist-card">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('card.title')}</h3>
        </div>
        <p className="mt-1 text-xs text-destructive" data-testid="ticket-checklist-error">
          {t('errors.loadFailed')}
        </p>
        <button
          type="button"
          className="mt-1 text-xs underline"
          data-testid="ticket-checklist-retry"
          onClick={() => { void refresh(); }}
        >
          {t('actions.retry')}
        </button>
      </div>
    );
  }

  return (
    <div ref={root} className="mt-3 border-t pt-3" data-testid="ticket-checklist-card">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('card.title')}</h3>
        <span className="text-xs text-muted-foreground" data-testid="ticket-checklist-progress">
          {t('card.progress', { done, total })}
        </span>
      </div>

      {!compact && (
        <p className="mt-0.5 text-[11px] italic text-muted-foreground">{t('card.internalOnly')}</p>
      )}

      {total === 0 ? (
        <p className="mt-1 text-xs text-muted-foreground" data-testid="ticket-checklist-empty">
          {t('card.empty')}
          {!compact && templates !== null && !hasTemplates && (
            <>
              {' '}
              <a href="/settings/ticketing#templates" className="underline hover:text-foreground" data-testid="ticket-checklist-templates-link">
                {t('card.createTemplate')}
              </a>
            </>
          )}
        </p>
      ) : (
        <ul className="mt-2 space-y-1.5">
          {items.map((item, index) => {
            const editing = editingId === item.id;
            return (
              <li key={item.id} data-focus-row={item.id} className="text-xs" data-testid={`ticket-checklist-item-${item.id}`}>
                {editing ? (
                  <div className="space-y-1 rounded-md border bg-muted/30 p-1.5">
                    {item.done && editLabel.trim() !== item.label && (
                      <p className="text-[11px] text-warning-ink" data-testid="ticket-checklist-edit-warning">
                        {t('editDoneWarning')}
                      </p>
                    )}
                    <input
                      type="text"
                      value={editLabel}
                      onChange={(e) => setEditLabel(e.target.value)}
                      aria-label={t('templates.stepLabelPlaceholder')}
                      autoFocus
                      className="w-full rounded-md border bg-background px-2 py-1 text-xs"
                      data-testid={`ticket-checklist-edit-label-${item.id}`}
                    />
                    <input
                      type="text"
                      value={editDetail}
                      onChange={(e) => setEditDetail(e.target.value)}
                      placeholder={t('card.detailPlaceholder')}
                      aria-label={t('card.detailPlaceholder')}
                      className="w-full rounded-md border bg-background px-2 py-1 text-xs"
                      data-testid={`ticket-checklist-edit-detail-${item.id}`}
                    />
                    <div className="flex justify-end gap-1">
                      <button
                        type="button"
                        onClick={cancelEdit}
                        className="rounded px-1.5 py-0.5 text-xs hover:bg-muted"
                        data-testid={`ticket-checklist-edit-cancel-${item.id}`}
                      >
                        {t('actions.cancel')}
                      </button>
                      <button
                        type="button"
                        onClick={() => void saveEdit()}
                        aria-disabled={!editLabel.trim() || busy}
                        className={`rounded bg-primary px-1.5 py-0.5 text-xs font-medium text-primary-foreground ${WAITS}`}
                        data-testid={`ticket-checklist-edit-save-${item.id}`}
                      >
                        {t('actions.save')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-start gap-1.5">
                    <input
                      type="checkbox"
                      checked={item.done}
                      onChange={() => void toggle(item)}
                      disabled={readOnly}
                      aria-disabled={busy}
                      data-focus-first
                      className={`mt-0.5 shrink-0 ${WAITS}`}
                      aria-label={item.label}
                      data-testid={`ticket-checklist-toggle-${item.id}`}
                    />
                    <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      <span className={item.done ? 'text-muted-foreground line-through' : undefined}>
                        {item.label}
                      </span>
                      {item.source === 'operator_task' && (
                        <span
                          data-testid={`ticket-checklist-operator-badge-${item.id}`}
                          className="ml-2 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium bg-primary/10 text-primary-ink"
                          title={t('operator.badgeTitle')}
                        >
                          {t('source.operator_task')}
                          {item.operatorTaskId && (
                            <a
                              data-testid={`ticket-checklist-operator-link-${item.id}`}
                              href={`/operator/tasks/${item.operatorTaskId}`}
                              className="underline underline-offset-2"
                            >
                              {t('operator.viewTask')}
                            </a>
                          )}
                        </span>
                      )}
                      {item.detail && (
                        <p className="text-muted-foreground">{item.detail}</p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      {!compact && (
                        <>
                          <button
                            type="button"
                            onClick={() => void move(index, -1)}
                            aria-disabled={busy || index === 0}
                            aria-label={t('actions.moveUpStep', { step: item.label })}
                            className="rounded px-1 text-xs text-muted-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-30"
                            data-testid={`ticket-checklist-up-${item.id}`}
                          >
                            &#9650;
                          </button>
                          <button
                            type="button"
                            onClick={() => void move(index, 1)}
                            aria-disabled={busy || index === items.length - 1}
                            aria-label={t('actions.moveDownStep', { step: item.label })}
                            className="rounded px-1 text-xs text-muted-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-30"
                            data-testid={`ticket-checklist-down-${item.id}`}
                          >
                            &#9660;
                          </button>
                        </>
                      )}
                      {!readOnly && (
                        <button
                          type="button"
                          onClick={() => openEdit(item)}
                          aria-label={t('actions.editStep', { step: item.label })}
                          data-opener={`edit-${item.id}`}
                          className="rounded px-1 py-0.5 text-xs hover:bg-muted"
                          data-testid={`ticket-checklist-edit-${item.id}`}
                        >
                          {t('actions.edit')}
                        </button>
                      )}
                      {!compact && (
                        <button
                          type="button"
                          onClick={() => { if (!busy) setPendingDelete(item); }}
                          aria-disabled={busy}
                          aria-label={t('actions.deleteStep', { step: item.label })}
                          className={`rounded px-1 py-0.5 text-xs text-destructive hover:bg-muted ${WAITS}`}
                          data-testid={`ticket-checklist-delete-${item.id}`}
                        >
                          {t('actions.delete')}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {!compact && (
        <div className="mt-2 flex gap-1.5" data-testid="ticket-checklist-add-form">
          <input
            ref={addInput}
            type="text"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void submitAdd(); }}
            placeholder={t('card.addPlaceholder')}
            aria-label={t('card.addPlaceholder')}
            className="min-w-0 flex-1 rounded-md border bg-background px-2 py-1 text-xs"
            autoFocus={started && total === 0}
            data-testid="ticket-checklist-add-input"
          />
          <button
            ref={addButton}
            type="button"
            onClick={() => void submitAdd()}
            aria-disabled={!newLabel.trim() || busy}
            className={`shrink-0 rounded-md border px-2 py-1 text-xs hover:bg-muted ${WAITS}`}
            data-testid="ticket-checklist-add"
          >
            {t('card.add')}
          </button>
        </div>
      )}

      {/* Apply a template. Compact mode is tick-and-read-only, so it never
          offers this. */}
      {/* While `templates === null` the answer is unknown. Offering the
          affordance anyway would flash a button on an EMPTY checklist that the
          very next render unmounts (the whole card returns null when no
          template exists) — so the unknown state only shows the button on a
          checklist that already has items, where the card stays mounted either
          way and the fetch stays lazy. */}
      {!compact && templatesFailed && (
        <div className="mt-2">
          <p className="text-xs text-destructive" data-testid="ticket-checklist-templates-error">
            {t('templates.errors.loadFailed')}
          </p>
          <button
            type="button"
            className="mt-1 text-xs underline"
            data-testid="ticket-checklist-templates-retry"
            onClick={() => {
              void loadTemplates();
            }}
          >
            {t('actions.retry')}
          </button>
        </div>
      )}

      {!compact &&
        !templatesFailed &&
        (pickerOpen || hasTemplates || (templates === null && total > 0)) && (
        <div className="mt-2">
          {pickerOpen ? (
            <div className="space-y-1.5 rounded-md border bg-muted/30 p-1.5" data-testid="ticket-checklist-template-picker">
              <select
                autoFocus
                className="w-full rounded-md border bg-background px-2 py-1 text-xs"
                aria-label={t('templates.apply')}
                data-testid="ticket-checklist-template-select"
                value={pickedTemplateId}
                onChange={(e) => setPickedTemplateId(e.target.value)}
              >
                <option value="">{t('templates.choosePlaceholder')}</option>
                {(templates ?? []).map((tpl) => (
                  <option
                    key={tpl.id}
                    value={tpl.id}
                    data-testid={`ticket-checklist-template-option-${tpl.id}`}
                  >
                    {tpl.orgId === null ? `${tpl.name} — ${t('templates.allOrganizations')}` : tpl.name}
                  </option>
                ))}
              </select>
              <label className="flex items-center gap-1.5 text-[11px]">
                <input
                  type="radio"
                  name="checklistApplyMode"
                  value="append"
                  checked={applyMode === 'append'}
                  onChange={() => setApplyMode('append')}
                  data-testid="ticket-checklist-apply-mode-append"
                />
                {t('templates.applyMode.append')}
              </label>
              <label className="flex items-center gap-1.5 text-[11px]">
                <input
                  type="radio"
                  name="checklistApplyMode"
                  value="replace_unticked"
                  checked={applyMode === 'replace_unticked'}
                  onChange={() => setApplyMode('replace_unticked')}
                  data-testid="ticket-checklist-apply-mode-replace"
                />
                {t('templates.applyMode.replaceUnticked')}
              </label>
              <div className="flex justify-end gap-1">
                <button
                  type="button"
                  onClick={() => { opener.current = 'picker'; setPickerOpen(false); }}
                  className="rounded px-1.5 py-0.5 text-xs hover:bg-muted"
                  data-testid="ticket-checklist-apply-cancel"
                >
                  {t('actions.cancel')}
                </button>
                <button
                  type="button"
                  onClick={() => void submitApply()}
                  aria-disabled={!pickedTemplateId || busy}
                  className={`rounded-md border px-2 py-0.5 text-xs hover:bg-muted ${WAITS}`}
                  data-testid="ticket-checklist-apply-submit"
                >
                  {t('templates.applyCta')}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={openPicker}
              data-opener="picker"
              className="text-xs underline text-muted-foreground hover:text-foreground"
              data-testid="ticket-checklist-apply-template"
            >
              {t('templates.apply')}
            </button>
          )}
        </div>
      )}

      {/* Save the current steps as a new template (#9180). Needs steps to save. */}
      {!compact && total > 0 && (
        <div className="mt-2">
          {saveOpen ? (
            <div className="space-y-1.5 rounded-md border bg-muted/30 p-1.5" data-testid="ticket-checklist-save-template-form">
              <input
                type="text"
                value={saveName}
                onChange={(e) => setSaveName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void submitSaveAsTemplate(); }}
                maxLength={200}
                autoFocus
                placeholder={t('templates.saveAs.name')}
                aria-label={t('templates.saveAs.name')}
                className="w-full rounded-md border bg-background px-2 py-1 text-xs"
                data-testid="ticket-checklist-save-template-name"
              />
              {canSavePartnerWide && (
                <label className="flex items-center gap-1.5 text-[11px]">
                  <input
                    type="checkbox"
                    checked={savePartnerWide}
                    onChange={(e) => setSavePartnerWide(e.target.checked)}
                    data-testid="ticket-checklist-save-template-partner"
                  />
                  {t('templates.saveAs.allOrganizations')}
                </label>
              )}
              <div className="flex justify-end gap-1">
                <button
                  type="button"
                  onClick={() => { opener.current = 'save'; setSaveOpen(false); }}
                  className="rounded px-1.5 py-0.5 text-xs hover:bg-muted"
                  data-testid="ticket-checklist-save-template-cancel"
                >
                  {t('actions.cancel')}
                </button>
                <button
                  type="button"
                  onClick={() => void submitSaveAsTemplate()}
                  aria-disabled={!saveName.trim() || busy}
                  className={`rounded-md border px-2 py-0.5 text-xs hover:bg-muted ${WAITS}`}
                  data-testid="ticket-checklist-save-template-submit"
                >
                  {t('templates.saveAs.submit')}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setSaveOpen(true)}
              data-opener="save"
              className="text-xs underline text-muted-foreground hover:text-foreground"
              data-testid="ticket-checklist-save-template"
            >
              {t('templates.saveAs.cta')}
            </button>
          )}
        </div>
      )}
      <ConfirmDialog
        open={pendingDelete !== null && !compact}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => { if (pendingDelete) void remove(pendingDelete.id); }}
        title={t('deleteConfirm.title')}
        message={t('deleteConfirm.message', { step: pendingDelete?.label ?? '' })}
        confirmLabel={t('actions.delete')}
        isLoading={busy}
        dialogTestId="ticket-checklist-delete-dialog"
        confirmTestId="ticket-checklist-delete-confirm"
      />
    </div>
  );
}
