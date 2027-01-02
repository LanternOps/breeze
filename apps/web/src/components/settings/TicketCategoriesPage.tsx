import { useTranslation } from 'react-i18next';
import { i18n } from '@/lib/i18n';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { ReadOnlyNote, useMayChange } from './PermissionFieldset';
import { useJwtClaims } from '@/lib/authScope';
import { runAction, ActionError } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import type { TicketPriority } from '../tickets/ticketConfig';
import { PRIORITY_OPTIONS, translatedPriorityLabel, type TFunction } from '../tickets/ticketWorkbenchTypes';
import { fetchTicketConfig, type TicketConfig } from '../../lib/ticketConfigApi';
import { parseSlaMinutes } from './slaMinutes';
import { useDiscardGuard } from './useDiscardGuard';
import { useUnsavedForm } from './unsavedForms';
import MissingFieldsHint from '../shared/MissingFieldsHint';
import ReadFailed from '../shared/ReadFailed';
import { useListFocus } from '../shared/list/useListFocus';
import WorkTypeSelect, { type WorkTypeOption } from '../shared/WorkTypeSelect';

interface Category {
  id: string;
  name: string;
  color: string;
  parentId: string | null;
  defaultPriority: string | null;
  responseSlaMinutes: number | null;
  resolutionSlaMinutes: number | null;
  defaultTimeEntryMinutes: number | null;
  defaultWorkTypeId?: string | null;
  sortOrder: number;
  isActive: boolean;
}

interface EditDraft {
  name: string;
  color: string;
  parentId: string;
  defaultPriority: string;
  responseSlaMinutes: string;
  resolutionSlaMinutes: string;
  defaultTimeEntryMinutes: string;
  defaultWorkTypeId: string | null;
}

const SLA_FIELDS = [
  { field: 'responseSlaMinutes', id: 'edit-response-sla', testId: 'ticket-category-edit-response-sla', label: 'ticketCategoriesPage.responseSLAMinutes' },
  { field: 'resolutionSlaMinutes', id: 'edit-resolution-sla', testId: 'ticket-category-edit-resolution-sla', label: 'ticketCategoriesPage.resolutionSLAMinutes' },
] as const;

/** As on Priorities, but a category takes a target from one minute up. */
const slaOf = (text: string) => {
  const minutes = parseSlaMinutes(text);
  return minutes === 0 ? undefined : minutes;
};

// Single comparator shared by hierarchyOrder and moveWithinSiblings — the
// rendered order and the move order MUST agree (sortOrder, name tiebreak), so
// don't fork this.
const byRank = (a: Category, b: Category) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name);

// One level of nesting only — the UI never offers non-root parents and the API
// stays two-level in practice.
function hierarchyOrder(cats: Category[]): Array<Category & { depth: number }> {
  const roots = cats.filter((c) => !c.parentId || !cats.some((p) => p.id === c.parentId));
  const out: Array<Category & { depth: number }> = [];
  for (const r of [...roots].sort(byRank)) {
    out.push({ ...r, depth: 0 });
    for (const ch of cats.filter((c) => c.parentId === r.id).sort(byRank)) {
      out.push({ ...ch, depth: 1 });
    }
  }
  // Defensive: the API tolerates deeper/cyclic parents (PATCH can produce a
  // grandchild whose parent is itself a child); never hide a row from
  // management — append anything not emitted above at depth 0.
  const emitted = new Set(out.map((c) => c.id));
  for (const c of cats.filter((cat) => !emitted.has(cat.id)).sort(byRank)) {
    out.push({ ...c, depth: 0 });
  }
  return out;
}

// Compute the new id order for `id`'s sibling group (same parentId) after a
// one-step move. Returns null when the move would fall off either edge or the
// id is unknown — callers disable the corresponding arrow on null. Shares
// byRank with hierarchyOrder so visual order and move order agree even when
// sortOrder values tie (pre-existing rows all start at 0) — for the normal
// two-level case; rows on hierarchyOrder's defensive orphan path group by
// their raw parentId here and may not be visually adjacent.
export function moveWithinSiblings(cats: Category[], id: string, dir: -1 | 1): string[] | null {
  const target = cats.find((c) => c.id === id);
  if (!target) return null;
  const siblings = cats
    .filter((c) => (c.parentId ?? null) === (target.parentId ?? null))
    .sort(byRank);
  const idx = siblings.findIndex((c) => c.id === id);
  const swap = idx + dir;
  if (swap < 0 || swap >= siblings.length) return null;
  const order = siblings.map((c) => c.id);
  [order[idx], order[swap]] = [order[swap], order[idx]];
  return order;
}

function defaultsSummary(c: Category, config: TicketConfig | null, t: TFunction): string {
  const parts: string[] = [];
  if (c.defaultPriority) parts.push(translatedPriorityLabel(config, c.defaultPriority as TicketPriority, t));
  if (c.responseSlaMinutes != null) parts.push(i18n.t('settings:ticketCategoriesPage.responseMinutes', { count: c.responseSlaMinutes }));
  if (c.resolutionSlaMinutes != null) parts.push(i18n.t('settings:ticketCategoriesPage.resolveMinutes', { count: c.resolutionSlaMinutes }));
  return parts.length > 0 ? parts.join(' · ') : '—';
}

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

export default function TicketCategoriesPage() {
  const { t } = useTranslation('settings');
  // The routes take a category from a person of the partner only.
  const jwt = useJwtClaims();
  const ofOneOrganization = jwt.status === 'resolved' && jwt.claims.scope === 'organization';
  const mayChange = useMayChange('tickets', 'write', { partnerWide: true }) && !ofOneOrganization;
  const [categories, setCategories] = useState<Category[]>([]);
  const [workTypes, setWorkTypes] = useState<WorkTypeOption[]>([]);
  /** The partner's own names of the priorities; null falls back to the general words. */
  const [config, setConfig] = useState<TicketConfig | null>(null);
  // False until the first answer: a list that is read again stays, also an empty one.
  const [everRead, setEverRead] = useState(false);
  // Counts the reads that failed since the last good one: each is said anew.
  const [error, setError] = useState(0);
  // Rows whose Activate or Deactivate is being sent: a second press sends nothing.
  const [toggling, setToggling] = useState<ReadonlySet<string>>(new Set());
  // What a change leaves behind: the button of the row, or of the one that took its place.
  const root = useRef<HTMLDivElement>(null);
  useListFocus(root, t('ticketingSettingsTabs.categories'));
  const nameInput = useRef<HTMLInputElement>(null);
  // Create form state
  const [name, setName] = useState('');
  const [color, setColor] = useState('#1c8a9e');
  const [createParentId, setCreateParentId] = useState('');
  const [adding, setAdding] = useState(false);

  // Edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<EditDraft>({
    name: '', color: '#1c8a9e', parentId: '', defaultPriority: '',
    responseSlaMinutes: '', resolutionSlaMinutes: '', defaultTimeEntryMinutes: '', defaultWorkTypeId: null
  });

  const [saving, setSaving] = useState(false);
  // After a Save that was not sent: says at each field what is wrong with it.
  const [showInvalid, setShowInvalid] = useState(false);
  // As the edit was opened: only what differs from it can be lost.
  const opened = useRef(draft);
  const editDirty = editingId !== null && JSON.stringify(draft) !== JSON.stringify(opened.current);
  /** A target that was stored is taken as it is, also one that could not be typed any more. */
  const targetOf = (field: (typeof SLA_FIELDS)[number]['field']) => {
    const text = draft[field];
    return text !== '' && text === opened.current[field] ? Number(text) : slaOf(text);
  };
  useUnsavedForm(editDirty);
  useUnsavedForm(name.trim() !== '');
  // What takes the place of the open edit once its text may go.
  const next = useRef<{ id: string; draft: EditDraft } | null>(null);
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: editDirty,
    busy: saving,
    onClose: () => {
      setShowInvalid(false);
      setEditingId(next.current?.id ?? null);
      if (next.current) {
        opened.current = next.current.draft;
        setDraft(next.current.draft);
      }
    },
  });

  const validDefaultTimeEntryMinutes = draft.defaultTimeEntryMinutes === '' || (
    Number.isInteger(Number(draft.defaultTimeEntryMinutes)) &&
    Number(draft.defaultTimeEntryMinutes) >= 1 && Number(draft.defaultTimeEntryMinutes) <= 1440
  );

  // Reads can overlap: only the latest one is shown.
  const loadSeq = useRef(0);
  // Changes that are being sent. A list read before or during one may show what
  // was there before it, so no such read is shown: the last change reads again.
  const changing = useRef(0);
  const load = useCallback(async () => {
    if (changing.current > 0) return;
    const seq = ++loadSeq.current;
    let read: Category[] | null = null;
    try {
      const res = await fetchWithAuth('/ticket-categories');
      if (res.ok) read = (await res.json()).data ?? [];
    } catch {
      // said in the table below
    }
    if (seq !== loadSeq.current) return;
    if (read) {
      setCategories(read);
      setEverRead(true);
    }
    setError((was) => (read ? 0 : was + 1));
  }, []);

  useEffect(() => { void load(); }, [load]);

  /** Sends one change; `saved` puts it into the list on screen, which is read again after it. */
  const change = useCallback(async <T,>(send: () => Promise<T>, saved?: (answer: T) => void) => {
    changing.current += 1;
    loadSeq.current += 1;
    try {
      const answer = await send();
      saved?.(answer);
    } finally {
      changing.current -= 1;
      void load();
    }
  }, [load]);
  // Only what was sent: the order, say, may have been changed since.
  const keep = (id: string, sent: Partial<Category>) => (answer: { data?: Partial<Category> } | null | undefined) => {
    const row = { ...sent, ...Object.fromEntries(Object.entries(answer?.data ?? {}).filter(([key]) => key in sent)) };
    setCategories((prev) => prev.map((c) => (c.id === id ? { ...c, ...row } : c)));
  };

  useEffect(() => {
    let cancelled = false;
    void fetchWithAuth('/billing-profiles/work-types?includeInactive=true').then(async (res) => {
      if (!res.ok) return;
      const body = await res.json();
      if (!cancelled) setWorkTypes(body.workTypes ?? []);
    }).catch(() => { /* The active picker reports its own load failures. */ });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchTicketConfig().then((read) => { if (!cancelled) setConfig(read); });
    return () => { cancelled = true; };
  }, []);

  const create = useCallback(async () => {
    if (adding) return;
    if (!name.trim()) {
      nameInput.current?.focus();
      return;
    }
    const body: Record<string, unknown> = { name: name.trim(), color };
    if (createParentId) body.parentId = createParentId;
    setAdding(true);
    try {
      await change(() => runAction({
        request: () => fetchWithAuth('/ticket-categories', { method: 'POST', body: JSON.stringify(body) }),
        errorFallback: t('ticketCategoriesPage.categoryCreationFailedRetry'),
        successMessage: t('ticketCategoriesPage.categoryCreated', { name: name.trim() }),
        onUnauthorized: UNAUTHORIZED
      }));
      setName('');
      setCreateParentId('');
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('ticketCategoriesPage.updateFailedRetry') });
    } finally {
      setAdding(false);
    }
  }, [name, color, createParentId, adding, change]);

  const toggleActive = useCallback(async (cat: Category) => {
    if (toggling.has(cat.id)) return;
    setToggling((prev) => new Set(prev).add(cat.id));
    try {
      await change(() => runAction<{ data?: Partial<Category> }>({
        request: () => fetchWithAuth(`/ticket-categories/${cat.id}`, { method: 'PATCH', body: JSON.stringify({ isActive: !cat.isActive }) }),
        errorFallback: t('ticketCategoriesPage.updateFailedRetry'),
        successMessage: cat.isActive
          ? t('ticketCategoriesPage.categoryDeactivated', { name: cat.name })
          : t('ticketCategoriesPage.categoryActivated', { name: cat.name }),
        onUnauthorized: UNAUTHORIZED
      }), keep(cat.id, { isActive: !cat.isActive }));
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('ticketCategoriesPage.updateFailedRetry') });
    } finally {
      setToggling((prev) => new Set([...prev].filter((id) => id !== cat.id)));
    }
  }, [toggling, change]);

  const startEdit = (cat: Category) => {
    // It is open already, with whatever was typed in it.
    if (editingId === cat.id) return;
    next.current = { id: cat.id, draft: {
      name: cat.name,
      color: cat.color,
      parentId: cat.parentId ?? '',
      defaultPriority: cat.defaultPriority ?? '',
      responseSlaMinutes: cat.responseSlaMinutes?.toString() ?? '',
      resolutionSlaMinutes: cat.resolutionSlaMinutes?.toString() ?? '',
      defaultTimeEntryMinutes: cat.defaultTimeEntryMinutes?.toString() ?? '',
      defaultWorkTypeId: cat.defaultWorkTypeId ?? null,
    } };
    requestClose();
  };
  const cancelEdit = () => {
    next.current = null;
    requestClose();
  };

  const saveEdit = useCallback(async (id: string) => {
    if (!draft.name.trim() || saving) return;
    const invalidField = SLA_FIELDS.find(({ field }) => targetOf(field) === undefined)?.id
      ?? (validDefaultTimeEntryMinutes ? undefined : 'edit-time-entry-minutes');
    if (invalidField) {
      setShowInvalid(true);
      document.getElementById(invalidField)?.focus();
      return;
    }
    const payload = {
      name: draft.name.trim(),
      color: draft.color,
      parentId: draft.parentId || null,
      defaultPriority: draft.defaultPriority || null,
      responseSlaMinutes: targetOf('responseSlaMinutes'),
      resolutionSlaMinutes: targetOf('resolutionSlaMinutes'),
      defaultTimeEntryMinutes: draft.defaultTimeEntryMinutes === '' ? null : Number(draft.defaultTimeEntryMinutes),
      defaultWorkTypeId: draft.defaultWorkTypeId,
    };
    setSaving(true);
    try {
      // In the list before the form closes: an edit that is opened now starts from it.
      await change(() => runAction<{ data?: Partial<Category> }>({
        request: () => fetchWithAuth(`/ticket-categories/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
        errorFallback: t('ticketCategoriesPage.updateFailedRetry'),
        successMessage: t('ticketCategoriesPage.categoryUpdated'),
        onUnauthorized: UNAUTHORIZED
      }), keep(id, payload));
      setShowInvalid(false);
      setEditingId(null);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('ticketCategoriesPage.updateFailedRetry') });
    } finally {
      setSaving(false);
    }
  }, [draft, saving, change, validDefaultTimeEntryMinutes]);

  const moveSeq = useRef(0);
  const move = useCallback(async (cat: Category, dir: -1 | 1) => {
    const order = moveWithinSiblings(categories, cat.id, dir);
    if (!order) return;
    // Optimistic: apply the new ranks locally, take them back on failure.
    const rank = new Map(order.map((id, i) => [id, i]));
    const seq = ++moveSeq.current;
    setCategories((prev) => prev.map((c) => (rank.has(c.id) ? { ...c, sortOrder: rank.get(c.id)! } : c)));
    try {
      await change(() => runAction({
        request: () => fetchWithAuth('/ticket-categories/reorder', { method: 'PUT', body: JSON.stringify({ ids: order }) }),
        errorFallback: t('ticketCategoriesPage.reorderFailedRetry'),
        successMessage: t('ticketCategoriesPage.orderSaved'),
        onUnauthorized: UNAUTHORIZED
      }));
    } catch (err) {
      // The read can fail too: back to the order it had, unless another move started from this one.
      if (seq === moveSeq.current) {
        const was = new Map(categories.map((c) => [c.id, c.sortOrder]));
        setCategories((prev) => prev.map((c) => ({ ...c, sortOrder: was.get(c.id) ?? c.sortOrder })));
      }
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('ticketCategoriesPage.updateFailedRetry') });
    }
  }, [categories, change]);

  // Root categories that can be a parent in the create form (active, no parent)
  const createParentOptions = categories.filter((c) => !c.parentId && c.isActive);

  // Parent options for edit: exclude self and self's children
  function editParentOptions(id: string): Category[] {
    const childIds = categories.filter((c) => c.parentId === id).map((c) => c.id);
    const excluded = new Set([id, ...childIds]);
    // Only allow roots (depth=0) as parents; exclude self/children
    return categories.filter((c) => !c.parentId && !excluded.has(c.id));
  }

  const ordered = useMemo(() => hierarchyOrder(categories), [categories]);

  return (
    <div ref={root} className="max-w-3xl" data-testid="ticket-categories-page">
      <h2 className="text-lg font-semibold" data-testid="ticket-categories-heading">{t('ticketingSettingsTabs.categories')}</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {t('ticketCategoriesPage.intro')}</p>

      <ReadOnlyNote allowed={mayChange} className="mt-4" />
      {mayChange && <div className="mt-4 flex flex-wrap items-end gap-2">
        <div className="min-w-40 flex-1">
          <label className="text-sm font-medium" htmlFor="cat-name">{t('ticketCategoriesPage.newCategory')}</label>
          <input
            ref={nameInput}
            id="cat-name"
            value={name}
            disabled={adding}
            onChange={(e) => setName(e.target.value)}
            className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
            data-testid="ticket-categories-name-input"
          />
        </div>
        <input
          type="color"
          value={color}
          onChange={(e) => setColor(e.target.value)}
          className="h-9 w-12 rounded-md border"
          aria-label={t('ticketCategoriesPage.categoryColor')}
          data-testid="ticket-categories-color-input"
        />
        <select
          value={createParentId}
          onChange={(e) => setCreateParentId(e.target.value)}
          className="min-w-0 max-w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
          aria-label={t('ticketCategoriesPage.parentCategory')}
          data-testid="ticket-categories-parent-input"
        >
          <option value="">{t('ticketCategoriesPage.none')}</option>
          {createParentOptions.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => void create()}
          aria-disabled={!name.trim() || adding}
          aria-describedby={name.trim() ? undefined : 'category-add-missing'}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          data-testid="ticket-categories-create-button"
        >
          {t('ticketCategoriesPage.add')}</button>
        {/* Seen at once: the field beside the button is empty. */}
        <div className="sr-only"><MissingFieldsHint id="category-add-missing" fields={name.trim() ? [] : [t('ticketCategoriesPage.newCategory')]} /></div>
      </div>}

      <div className="mt-4 overflow-x-auto">
      <table className="min-w-full divide-y" data-testid="ticket-categories-table">
        <thead className="bg-muted/40">
          <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <th className="px-4 py-2">{t('ticketCategoriesPage.name')}</th>
            <th className="px-4 py-2">{t('ticketCategoriesPage.defaults')}</th>
            <th className="px-4 py-2">{t('ticketCategoriesPage.status')}</th>
            <th className="px-4 py-2" />
          </tr>
        </thead>
        <tbody className="divide-y">
          {/* A list that is read again stays: an edit is open in it. */}
          {error > 0 && (
            <tr>
              <td colSpan={4} className="px-4 py-2">
                <ReadFailed variant="warning" message={<span key={error}>{everRead ? t('common:stateParts.error.refreshFailed') : t('ticketCategoriesPage.categoriesFailedToLoad')}</span>} onRetry={load} testId="ticket-categories-error" retryTestId="ticket-categories-retry" />
              </td>
            </tr>
          )}
          {!everRead && error === 0 ? (
            <tr><td colSpan={4} className="px-4 py-6 text-center text-sm text-muted-foreground">{t('ticketCategoriesPage.loading')}</td></tr>
          ) : null}
          {!everRead || categories.length > 0 ? null : (
            <tr>
              <td colSpan={4} className="px-4 py-6 text-center text-sm text-muted-foreground" data-testid="ticket-categories-empty">
                {t('ticketCategoriesPage.noCategoriesYetAddTheFirstOneAbove')}</td>
            </tr>
          )}
          {ordered.map((c) => (
            <Fragment key={c.id}>
              <tr key={c.id} data-testid={`ticket-category-row-${c.id}`} data-focus-row={c.id} data-depth={c.depth}>
                <td className="px-4 py-2 text-sm">
                  {/* Indent here, not on the cell: the density rules set the cell's
                      px-4 padding with !important and would flatten the hierarchy. */}
                  <div className={`min-w-32 [overflow-wrap:anywhere] ${c.depth > 0 ? 'pl-6' : ''}`} data-testid={`ticket-category-name-${c.id}`}>
                    {c.depth > 0 && <span className="mr-1.5 text-muted-foreground" aria-hidden="true">└</span>}
                    <span className="mr-1.5 inline-block h-3 w-3 rounded-sm align-middle" style={{ backgroundColor: c.color }} />
                    {c.name}
                  </div>
                </td>
                <td className="px-4 py-2 text-sm text-muted-foreground">{defaultsSummary(c, config, t)}</td>
                <td className="px-4 py-2 text-sm">{c.isActive ? t('ticketCategoriesPage.active') : t('ticketCategoriesPage.inactive')}</td>
                <td className="px-4 py-2 text-right space-x-2">
                  {mayChange && <>
                  <button
                    type="button"
                    onClick={() => void move(c, -1)}
                    aria-disabled={moveWithinSiblings(categories, c.id, -1) === null}
                    className="text-sm text-muted-foreground hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-30"
                    aria-label={t('ticketCategoriesPage.moveUp', { name: c.name })}
                    data-testid={`ticket-category-move-up-${c.id}`}
                  >
                    ▲
                  </button>
                  <button
                    type="button"
                    onClick={() => void move(c, 1)}
                    aria-disabled={moveWithinSiblings(categories, c.id, 1) === null}
                    className="text-sm text-muted-foreground hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-30"
                    aria-label={t('ticketCategoriesPage.moveDown', { name: c.name })}
                    data-testid={`ticket-category-move-down-${c.id}`}
                  >
                    ▼
                  </button>
                  <button
                    type="button"
                    onClick={() => startEdit(c)}
                    data-focus-first=""
                    aria-label={t('rowAction', { action: t('ticketCategoriesPage.edit'), name: c.name })}
                    className="text-sm text-muted-foreground hover:text-foreground"
                    data-testid={`ticket-category-edit-${c.id}`}
                  >
                    {t('ticketCategoriesPage.edit')}</button>
                  <button
                    type="button"
                    onClick={() => void toggleActive(c)}
                    aria-disabled={toggling.has(c.id)}
                    aria-label={t('rowAction', { action: c.isActive ? t('ticketCategoriesPage.deactivate') : t('ticketCategoriesPage.activate'), name: c.name })}
                    className="text-sm text-muted-foreground hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                    data-testid={`ticket-category-toggle-${c.id}`}
                  >
                    {c.isActive ? t('ticketCategoriesPage.deactivate') : t('ticketCategoriesPage.activate')}
                  </button>
                  </>}
                </td>
              </tr>
              {editingId === c.id && (
                <tr key={`edit-${c.id}`} data-focus-row={c.id}>
                  <td colSpan={4} className="bg-muted/30 px-4 py-3">
                    {/* The edit closes with the answer: text typed meanwhile would go with it. */}
                    <fieldset disabled={saving} className="grid min-w-0 grid-cols-2 gap-3">
                      <div>
                        <label className="text-xs font-medium" htmlFor="edit-name">{t('ticketCategoriesPage.name')}</label>
                        <input
                          value={draft.name}
                          onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                          className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                          id="edit-name"
                          data-testid="ticket-category-edit-name"
                        />
                      </div>
                      <div>
                        <label className="text-xs font-medium" htmlFor="edit-color">{t('ticketCategoriesPage.color')}</label>
                        <input
                          type="color"
                          value={draft.color}
                          onChange={(e) => setDraft((d) => ({ ...d, color: e.target.value }))}
                          className="h-9 w-full rounded-md border"
                          id="edit-color"
                          data-testid="ticket-category-edit-color"
                        />
                      </div>
                      <div>
                        <label className="text-xs font-medium" htmlFor="edit-parent">{t('ticketCategoriesPage.parent')}</label>
                        <select
                          value={draft.parentId}
                          onChange={(e) => setDraft((d) => ({ ...d, parentId: e.target.value }))}
                          className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                          id="edit-parent"
                          data-testid="ticket-category-edit-parent"
                        >
                          <option value="">{t('ticketCategoriesPage.none')}</option>
                          {editParentOptions(c.id).map((p) => (
                            <option key={p.id} value={p.id}>{p.name}</option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="text-xs font-medium" htmlFor="edit-priority">{t('ticketCategoriesPage.defaultPriority')}</label>
                        <select
                          value={draft.defaultPriority}
                          onChange={(e) => setDraft((d) => ({ ...d, defaultPriority: e.target.value }))}
                          className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                          id="edit-priority"
                          data-testid="ticket-category-edit-priority"
                        >
                          <option value="">{t('ticketCategoriesPage.none')}</option>
                          {PRIORITY_OPTIONS.map((p) => (
                            <option key={p} value={p}>{translatedPriorityLabel(config, p, t)}</option>
                          ))}
                        </select>
                      </div>
                      <p className="col-span-2 text-xs text-warning-ink" data-testid="ticket-category-sla-direction-note">
                        {t('ticketCategoriesPage.categorySlaOverridesOrgNote')}
                      </p>
                      {SLA_FIELDS.map(({ field, id, testId, label }) => {
                        const invalid = showInvalid && targetOf(field) === undefined;
                        return (
                          <div key={field}>
                            <label className="text-xs font-medium" htmlFor={id}>{t(/* i18n-dynamic */ label)}</label>
                            <input
                              type="text"
                              value={draft[field]}
                              onChange={(e) => setDraft((d) => ({ ...d, [field]: e.target.value }))}
                              aria-invalid={invalid || undefined}
                              aria-describedby={invalid ? `${id}-error` : 'edit-sla-format'}
                              className={`w-full rounded-md border bg-background px-2.5 py-1.5 text-sm ${invalid ? 'border-destructive' : ''}`}
                              id={id}
                              data-testid={testId}
                            />
                            {invalid && <p id={`${id}-error`} role="alert" className="mt-1 text-xs text-destructive" data-testid={`${testId}-error`}>{t('ticketPrioritiesTab.slaTimeInvalid')}</p>}
                          </div>
                        );
                      })}
                      <p id="edit-sla-format" className="col-span-2 text-xs text-muted-foreground">{t('ticketPrioritiesTab.slaTimeFormat')}</p>
                      <div>
                        <label className="text-xs font-medium" htmlFor="edit-time-entry-minutes">{t('ticketCategoriesPage.defaultTimeEntryMinutes')}</label>
                        <input
                          type="number"
                          aria-invalid={(showInvalid && !validDefaultTimeEntryMinutes) || undefined}
                          aria-describedby={showInvalid && !validDefaultTimeEntryMinutes ? 'edit-time-entry-minutes-error' : undefined}
                          min={1}
                          max={1440}
                          step={1}
                          value={draft.defaultTimeEntryMinutes}
                          onChange={(e) => setDraft((d) => ({ ...d, defaultTimeEntryMinutes: e.target.value }))}
                          className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                          id="edit-time-entry-minutes"
                          data-testid="category-default-time-entry-minutes"
                        />
                        {showInvalid && !validDefaultTimeEntryMinutes && <p id="edit-time-entry-minutes-error" role="alert" className="mt-1 text-xs text-destructive" data-testid="category-default-time-entry-minutes-error">{t('ticketCategoriesPage.defaultTimeEntryMinutesInvalid')}</p>}
                      </div>
                      <div>
                        <label className="flex flex-col gap-1 text-xs font-medium">
                          {t('ticketCategories.defaultWorkType')}
                          <WorkTypeSelect
                            testId="ticket-category-default-work-type"
                            value={draft.defaultWorkTypeId}
                            fallbackOption={workTypes.find((workType) => workType.id === draft.defaultWorkTypeId)}
                            onChange={(defaultWorkTypeId) => setDraft((d) => ({ ...d, defaultWorkTypeId }))}
                          />
                        </label>
                        <p className="mt-1 text-xs text-muted-foreground">{t('ticketCategories.defaultWorkTypeHelp')}</p>
                      </div>
                    </fieldset>
                    <div className="mt-3">
                      <MissingFieldsHint id="category-edit-missing" fields={draft.name.trim() ? [] : [t('ticketCategoriesPage.name')]} />
                    </div>
                    <div className="mt-3 flex gap-2">
                      <button
                        type="button"
                        onClick={() => void saveEdit(c.id)}
                        aria-disabled={saving || !draft.name.trim()}
                        aria-describedby={draft.name.trim() ? undefined : 'category-edit-missing'}
                        className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                        data-testid={`ticket-category-save-${c.id}`}
                      >
                        {t('ticketCategoriesPage.save')}</button>
                      <button
                        type="button"
                        onClick={cancelEdit}
                        aria-disabled={saving}
                        className="rounded-md border px-3 py-1.5 text-sm font-medium aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                        data-testid={`ticket-category-cancel-${c.id}`}
                      >
                        {t('ticketCategoriesPage.cancel')}</button>
                    </div>
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
      </div>
      {discardDialog}
    </div>
  );
}
