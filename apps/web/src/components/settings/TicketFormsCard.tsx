import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Layers } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  ticketFormFieldsSchema,
  TICKET_FORM_FIELD_TYPES,
  type TicketFormField,
  type TicketFormFieldType
} from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { ReadOnlyNote, useMayChange } from './PermissionFieldset';
import { fetchAllOrganizationsFrom } from '../../lib/fetchAllOrganizations';
import { runAction, ActionError } from '@/lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import TicketFormFields from '../tickets/TicketFormFields';
import { OwnerOrgName } from './OrgName';
import { SortedList } from './SortedList';
import Drawer from '../shared/Drawer';
import ReadFailed from '../shared/ReadFailed';
import { useListFocus } from '../shared/list/useListFocus';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { useDiscardGuard } from './useDiscardGuard';
import { useUnsavedForm } from './unsavedForms';

interface TicketForm {
  id: string;
  orgId: string | null;
  partnerId: string | null;
  name: string;
  description: string | null;
  categoryId: string | null;
  fields: TicketFormField[];
  titleTemplate: string | null;
  descriptionIntro: string | null;
  defaultPriority: string | null;
  // Partner-wide allowlist: null (or absent) = visible to all the partner's orgs;
  // a non-empty array = only those orgs. Never `[]` (server normalizes empty → null).
  visibleOrgIds?: string[] | null;
  showInPortal: boolean;
  isActive: boolean;
  sortOrder: number;
}

interface OrgOption {
  id: string;
  name: string;
}
interface CategoryOption {
  id: string;
  name: string;
  isActive?: boolean;
}

// Editor field row: admins never hand-author keys. A stored field keeps the key
// it has (title templates and answers refer to it); a new one gets its key from
// the label at build time.
interface DraftField {
  key?: string;
  label: string;
  type: TicketFormFieldType;
  required: boolean;
  helpText: string;
  placeholder: string;
  optionsText: string; // one option per line (select only)
  expanded: boolean;
}

interface FormDraft {
  name: string;
  description: string;
  categoryId: string;
  ownerScope: 'partner' | 'organization';
  orgId: string;
  // Partner-wide allowlist editor state. `limitOrgs` unchecked → save `null` (all
  // orgs); checked → `visibleOrgIds` (min 1, enforced client-side — never send `[]`).
  limitOrgs: boolean;
  visibleOrgIds: string[];
  fields: DraftField[];
  titleTemplate: string;
  descriptionIntro: string;
  defaultPriority: string;
  showInPortal: boolean;
  isActive: boolean;
  sortOrder: number;
}

/** `opened`: the work in the draft as the editor was opened. Only what differs from it can be lost. */
type Editing = { id?: string; draft: FormDraft; opened: string } | null;

const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;

const EMPTY_FIELD: DraftField = {
  label: '',
  type: 'text',
  required: false,
  helpText: '',
  placeholder: '',
  optionsText: '',
  expanded: false
};

const EMPTY_FIELD_TEXT = JSON.stringify(EMPTY_FIELD);

/** What of a draft is somebody's work: not which fields are unfolded, nor an added field with nothing in it. */
function workOf(draft: FormDraft): string {
  const fields = draft.fields.map((field) => JSON.stringify({ ...field, expanded: false })).filter((field) => field !== EMPTY_FIELD_TEXT);
  return JSON.stringify({ ...draft, fields });
}

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

function slugifyKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^[^a-z]+/, '')
    .replace(/_+$/, '')
    .slice(0, 50);
}

/** Stored keys as they are, else unique ones from the labels; collisions get a `_2`, `_3`… suffix. */
function fieldKeys(fields: DraftField[]): string[] {
  const used = new Set(fields.flatMap((f) => f.key ?? []));
  return fields.map(({ key: stored, label }) => {
    if (stored) return stored;
    const base = slugifyKey(label) || 'field';
    let key = base;
    let n = 2;
    while (used.has(key)) {
      const suffix = `_${n++}`;
      key = base.slice(0, 50 - suffix.length) + suffix;
    }
    used.add(key);
    return key;
  });
}

/** Build the shared TicketFormField[] (with derived keys) from the draft rows. */
function buildFields(fields: DraftField[]): TicketFormField[] {
  const keys = fieldKeys(fields);
  return fields.map((f, i) => {
    const field: TicketFormField = {
      key: keys[i],
      label: f.label.trim(),
      type: f.type,
      required: f.required
    };
    if (f.helpText.trim()) field.helpText = f.helpText.trim();
    if (f.placeholder.trim()) field.placeholder = f.placeholder.trim();
    if (f.type === 'select') {
      const opts = f.optionsText
        .split('\n')
        .map((o) => o.trim())
        .filter(Boolean);
      if (opts.length) field.options = opts;
    }
    return field;
  });
}

function draftFromForm(form: TicketForm): FormDraft {
  return {
    name: form.name,
    description: form.description ?? '',
    categoryId: form.categoryId ?? '',
    // Ownership is immutable on edit; seed something valid but the fieldset is hidden.
    ownerScope: form.orgId === null ? 'partner' : 'organization',
    orgId: form.orgId ?? '',
    limitOrgs: form.visibleOrgIds != null,
    visibleOrgIds: form.visibleOrgIds ?? [],
    fields: form.fields.map((f) => ({
      key: f.key,
      label: f.label,
      type: f.type,
      required: f.required,
      helpText: f.helpText ?? '',
      placeholder: f.placeholder ?? '',
      optionsText: (f.options ?? []).join('\n'),
      expanded: false
    })),
    titleTemplate: form.titleTemplate ?? '',
    descriptionIntro: form.descriptionIntro ?? '',
    defaultPriority: form.defaultPriority ?? '',
    showInPortal: form.showInPortal,
    isActive: form.isActive,
    sortOrder: form.sortOrder
  };
}

function emptyDraft(): FormDraft {
  return {
    name: '',
    description: '',
    categoryId: '',
    ownerScope: 'partner',
    orgId: '',
    limitOrgs: false,
    visibleOrgIds: [],
    fields: [],
    titleTemplate: '',
    descriptionIntro: '',
    defaultPriority: '',
    showInPortal: true,
    isActive: true,
    sortOrder: 0
  };
}

const inputCls = 'w-full rounded-md border bg-background px-2.5 py-1.5 text-sm';

export default function TicketFormsCard() {
  const { t } = useTranslation('settings');
  const mayChange = useMayChange('tickets', 'write');
  const mayChangeShared = useMayChange('tickets', 'write', { partnerWide: true });
  const [forms, setForms] = useState<TicketForm[]>([]);
  const [orgs, setOrgs] = useState<OrgOption[]>([]);
  const [categories, setCategories] = useState<CategoryOption[]>([]);
  // False until the first answer: a list that is read again stays on screen.
  const [everRead, setEverRead] = useState(false);
  // Counts the reads that failed since the last good one: each is said anew.
  const [error, setError] = useState(0);
  const [orgsLoadFailed, setOrgsLoadFailed] = useState(false);
  const [editing, setEditing] = useState<Editing>(null);
  const [saving, setSaving] = useState(false);
  // `key` is new for each refused Save: the same reason is said again.
  // `wrong` is the id of the first field that is wrong, until something is changed.
  const [issues, setIssueList] = useState<{ key: number; list: string[]; wrong?: string }>({ key: 0, list: [] });
  const setIssues = (list: string[], wrong?: string) => setIssueList((was) => ({ key: was.key + 1, list, wrong }));
  const clearWrong = () => setIssueList((was) => (was.wrong ? { ...was, wrong: undefined } : was));
  const wrongProps = (id: string) => (issues.wrong === id ? { 'aria-invalid': true, 'aria-describedby': 'ticket-form-issues' } : {});
  const [previewValues, setPreviewValues] = useState<Record<string, unknown>>({});
  const [deleting, setDeleting] = useState<TicketForm | null>(null);
  const [removing, setRemoving] = useState(false);

  // Reads can overlap: only the latest one is shown.
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    // What failed last time stays until the answer: its Retry keeps the focus.
    // allSettled so a REJECTED optional fetch (network error) degrades the same
    // as a non-ok response — only the forms list is allowed to hard-fail.
    const [formsR, catsR, orgsR] = await Promise.allSettled([
      fetchWithAuth('/ticket-forms'),
      fetchWithAuth('/ticket-categories'),
      fetchAllOrganizationsFrom<OrgOption>('/orgs/organizations')
    ]);
    if (seq !== loadSeq.current) return;
    // The forms list is the critical resource — a rejection OR non-ok is a hard error.
    if (formsR.status !== 'fulfilled' || !formsR.value.ok) {
      setError((was) => was + 1);
      return;
    }
    const formsBody = (await formsR.value.json()) as { data?: TicketForm[] };
    if (seq !== loadSeq.current) return;
    setForms(formsBody.data ?? []);
    setError(0);
    setEverRead(true);
    // Categories / orgs are editor option lists — degrade to empty on rejection
    // OR non-ok, never hard-failing the card.
    if (catsR.status === 'fulfilled' && catsR.value.ok) {
      const b = (await catsR.value.json()) as { data?: CategoryOption[] };
      if (seq !== loadSeq.current) return;
      setCategories((b.data ?? []).filter((c) => c.isActive !== false));
    } else {
      console.warn(
        '[ticket-forms] categories failed to load; editor category list will be empty',
        catsR.status === 'rejected' ? catsR.reason : catsR.value.status
      );
      setCategories([]);
    }
    if (orgsR.status === 'fulfilled') {
      setOrgs(orgsR.value);
      setOrgsLoadFailed(false);
    } else {
      console.warn(
        '[ticket-forms] organizations failed to load; org-scoped form creation is blocked',
        orgsR.reason
      );
      setOrgs([]);
      setOrgsLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = editing !== null && workOf(editing.draft) !== editing.opened;
  useUnsavedForm(dirty);
  // What takes the place of the open form once its text may go.
  const next = useRef<Editing>(null);
  const showNext = () => {
    setIssues([]);
    setPreviewValues({});
    setEditing(next.current);
  };
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: saving, onClose: showNext });
  const open = (id: string | undefined, draft: FormDraft) => {
    // It is open already, with whatever was typed in it.
    if (editing && editing.id === id) return;
    next.current = { id, draft, opened: workOf(draft) };
    requestClose();
  };
  const openNew = () => open(undefined, { ...emptyDraft(), ...(mayChangeShared ? {} : { ownerScope: 'organization' as const }) });
  const openEdit = (form: TicketForm) => open(form.id, draftFromForm(form));
  const cancelEdit = () => {
    next.current = null;
    requestClose();
  };
  const closeEditor = () => {
    setEditing(null);
    setIssues([]);
  };

  const patchDraft = (patch: Partial<FormDraft>) => {
    clearWrong();
    setEditing((e) => (e ? { ...e, draft: { ...e.draft, ...patch } } : e));
  };
  const patchField = (i: number, patch: Partial<DraftField>) => {
    clearWrong();
    setEditing((e) =>
      e ? { ...e, draft: { ...e.draft, fields: e.draft.fields.map((f, idx) => (idx === i ? { ...f, ...patch } : f)) } } : e
    );
  };
  const addField = () =>
    setEditing((e) => (e ? { ...e, draft: { ...e.draft, fields: [...e.draft.fields, { ...EMPTY_FIELD }] } } : e));
  // Where the focus goes once it is drawn. Rows of fields are keyed by their place, so a moved one does not take it along.
  const fieldFocus = useRef<string | null>(null);
  const removeField = (i: number) => {
    const last = (editing?.draft.fields.length ?? 1) - 2;
    // Not the next Remove: a second press would take that field too.
    fieldFocus.current = last < 0 ? 'ticket-form-field-add' : `ticket-form-field-label-${Math.min(i, last)}`;
    setEditing((e) => (e ? { ...e, draft: { ...e.draft, fields: e.draft.fields.filter((_, idx) => idx !== i) } } : e));
  };
  const moveField = (i: number, dir: -1 | 1) => {
    if (!editing?.draft.fields[i + dir]) return;
    fieldFocus.current = `ticket-form-field-${dir < 0 ? 'up' : 'down'}-${i + dir}`;
    setEditing((e) => {
      if (!e) return e;
      const j = i + dir;
      if (j < 0 || j >= e.draft.fields.length) return e;
      const next = [...e.draft.fields];
      [next[i], next[j]] = [next[j], next[i]];
      return { ...e, draft: { ...e.draft, fields: next } };
    });
  };
  useEffect(() => {
    if (fieldFocus.current) document.getElementById(fieldFocus.current)?.focus();
    fieldFocus.current = null;
  }, [editing?.draft.fields, issues.key]);
  // Toggle an org in the partner-wide allowlist; preserves click order so the
  // saved array matches selection order.
  const toggleVisibleOrg = (id: string) =>
    setEditing((e) => {
      if (!e) return e;
      const next = e.draft.visibleOrgIds.includes(id)
        ? e.draft.visibleOrgIds.filter((x) => x !== id)
        : [...e.draft.visibleOrgIds, id];
      return { ...e, draft: { ...e.draft, visibleOrgIds: next } };
    });

  // Field keys + built fields for the current draft (drives read-only key labels + preview).
  const draft = editing?.draft;
  const derivedKeys = useMemo(() => (draft ? fieldKeys(draft.fields) : []), [draft]);
  const fieldName = (i: number) => draft?.fields[i]?.label.trim() || derivedKeys[i];
  const previewFields = useMemo(() => (draft ? buildFields(draft.fields) : []), [draft]);

  const save = useCallback(async () => {
    if (!editing || saving) return;
    const d = editing.draft;
    const localIssues: string[] = [];
    // The ids of the fields the issues are about, in the same order.
    const wrong: string[] = [];
    const refuse = (issue: string, id: string) => {
      localIssues.push(issue);
      wrong.push(id);
    };
    if (!d.name.trim()) refuse(t('ticketFormsCard.validation.nameRequired'), 'ticket-form-name');
    // Org-scoped create needs an org. If orgs FAILED to load, the inline
    // `ticket-form-orgs-error` notice (with retry) is the honest feedback — emit
    // the "select an org" line only when orgs are actually available to pick.
    const orgScopeNeedsOrg = editing.id === undefined && d.ownerScope === 'organization' && !d.orgId;
    const orgScopeBlockedByLoad = orgScopeNeedsOrg && orgsLoadFailed;
    if (orgScopeNeedsOrg && !orgsLoadFailed) {
      refuse(t('ticketFormsCard.validation.selectOrgRequired'), 'ticket-form-owner-org-select');
    }
    // Allowlist is only meaningful on partner-wide forms. Checked-but-empty is
    // unrepresentable: force a choice rather than silently sending null/[].
    if (d.ownerScope === 'partner' && d.limitOrgs && d.visibleOrgIds.length === 0) {
      refuse(t('ticketFormsCard.validation.limitOrgsRequired'), 'ticket-form-limit-orgs');
    }
    const built = buildFields(d.fields);
    const parsed = ticketFormFieldsSchema.safeParse(built);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const path = issue.path.length
          ? t('ticketFormsCard.validation.fieldPrefix', { path: issue.path.join('.') })
          : '';
        // Options can be folded away; without a field of its own it is about the list of fields.
        const [at, part] = issue.path;
        refuse(`${path}${issue.message}`, typeof at !== 'number' ? 'ticket-form-field-add' : `ticket-form-field-${part === 'options' ? 'options' : 'label'}-${at}`);
      }
    }
    // Title-template typo guard: every {{token}} must name a derived field key,
    // else the rendered ticket title silently drops it. Cheap, deterministic.
    if (d.titleTemplate.trim()) {
      const keys = new Set(built.map((f) => f.key));
      const seen = new Set<string>();
      for (const m of d.titleTemplate.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)) {
        const token = m[1];
        if (!token || keys.has(token) || seen.has(token)) continue;
        seen.add(token);
        refuse(
          t('ticketFormsCard.validation.unknownFieldKey', {
            tokenSyntax: `{{${token}}}`,
            keys: built.map((f) => f.key).join(', ') || t('ticketFormsCard.validation.noKeysAvailable')
          }),
          'ticket-form-title-template'
        );
      }
    }
    if (localIssues.length) {
      const options = /^ticket-form-field-options-(\d+)$/.exec(wrong[0]!);
      if (options) patchField(Number(options[1]), { expanded: true });
      setIssues(localIssues, wrong[0]);
      // At the next drawing: the field can just be unfolding.
      fieldFocus.current = wrong[0]!;
      return;
    }
    // Org-scope create blocked purely because orgs couldn't load: block the POST
    // (the inline notice already explains why) without a misleading issue line.
    if (orgScopeBlockedByLoad) {
      setIssues([]);
      document.getElementById('ticket-form-orgs-retry')?.focus();
      return;
    }
    setIssues([]);
    setSaving(true);

    const isCreate = editing.id === undefined;
    const base: Record<string, unknown> = {
      name: d.name.trim(),
      fields: built,
      showInPortal: d.showInPortal,
      isActive: d.isActive,
      sortOrder: d.sortOrder
    };
    // Clearable optionals: on CREATE, empty means "not set" — omit the key.
    // On EDIT, the update schema is .partial(), so an omitted key silently
    // keeps the stored value — a cleared input must send an explicit null.
    const setOptional = (key: string, value: string) => {
      const v = value.trim();
      if (v) base[key] = v;
      else if (!isCreate) base[key] = null;
    };
    setOptional('description', d.description);
    setOptional('categoryId', d.categoryId);
    setOptional('titleTemplate', d.titleTemplate);
    setOptional('descriptionIntro', d.descriptionIntro);
    setOptional('defaultPriority', d.defaultPriority);

    // Allowlist only on partner-wide forms (both create and edit; for edit,
    // ownerScope is derived from orgId === null). Unchecked → null (all orgs);
    // checked → the selected ids. Org-owned forms never carry the key (API 400s).
    if (d.ownerScope === 'partner') {
      base.visibleOrgIds = d.limitOrgs ? d.visibleOrgIds : null;
    }

    try {
      await runAction({
        // CREATE also sends the immutable ownership axis; UPDATE (schema is
        // .partial()) sends only the mutable base.
        //
        // Kept inline rather than hoisted to a `const request`: the
        // no-silent-mutations guard is a *lexical* AST check, so a thunk
        // defined outside the runAction(...) call reads as an unwrapped
        // mutation even though it is passed straight in (#2429).
        request: isCreate
          ? () => {
              const body: Record<string, unknown> = { ...base, ownerScope: d.ownerScope };
              if (d.ownerScope === 'organization') body.orgId = d.orgId;
              return fetchWithAuth('/ticket-forms', { method: 'POST', body: JSON.stringify(body) });
            }
          : () => fetchWithAuth(`/ticket-forms/${editing.id}`, { method: 'PUT', body: JSON.stringify(base) }),
        successMessage: t('ticketFormsCard.formSaved'),
        errorFallback: t('ticketFormsCard.saveFailed'),
        onUnauthorized: UNAUTHORIZED
      });
      // In the list before the form closes: an edit that is opened now starts from it.
      if (!isCreate) setForms((prev) => prev.map((f) => (f.id === editing.id ? { ...f, ...base } : f)));
      closeEditor();
      void load();
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
      // ActionError already surfaced a toast via runAction; keep the editor open.
    } finally {
      setSaving(false);
    }
  }, [editing, saving, load, orgsLoadFailed]);

  const remove = async (form: TicketForm) => {
    setRemoving(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/ticket-forms/${form.id}`, { method: 'DELETE' }),
        successMessage: t('ticketFormsCard.formDeleted'),
        errorFallback: t('ticketFormsCard.deleteFailed'),
        onUnauthorized: UNAUTHORIZED
      });
      setDeleting(null);
      setForms((prev) => prev.filter((f) => f.id !== form.id));
      setEditing((open) => (open?.id === form.id ? null : open));
      void load();
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
      // Said by runAction; the question stays for another try.
    } finally {
      setRemoving(false);
    }
  };

  // After a delete the focus goes to the row that took the place.
  const root = useRef<HTMLDivElement>(null);
  useListFocus(root, t('ticketFormsCard.heading'));

  return (
    <div ref={root} className="max-w-4xl" data-testid="ticket-forms-card">
      <section className="rounded-lg border p-4">
        <div className="mb-3 flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold">{t('ticketFormsCard.heading')}</h2>
            <p className="text-xs text-muted-foreground">{t('ticketFormsCard.subheading')}</p>
          </div>
          {mayChange && <button
            type="button"
            onClick={openNew}
            className="shrink-0 whitespace-nowrap rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground"
            data-testid="ticket-form-create"
          >
            {t('ticketFormsCard.newForm')}
          </button>}
        </div>
        <ReadOnlyNote allowed={mayChange} />

        {editing && draft && (
          <Drawer
            open
            onClose={cancelEdit}
            closeDisabled={saving}
            title={editing.id === undefined ? t('ticketFormsCard.newForm') : t('ticketFormsCard.editTitle')}
            width="max-w-4xl"
            dataTestId="ticket-form-editor"
          >
            <div className="flex-1 overflow-y-auto px-5 py-4">
            {/* The editor closes with the answer: text typed meanwhile would go with it. */}
            <fieldset disabled={saving} className="contents">
            <div className="grid gap-4 md:grid-cols-2">
              {/* Left column: form metadata + field editor */}
              <div className="space-y-3">
                {editing.id === undefined && (
                  <fieldset className="space-y-2 rounded-md border p-3" data-testid="ticket-form-owner">
                    <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">{t('ticketFormsCard.scopeLegend')}</legend>
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="radio"
                        name="ticket-form-owner-scope"
                        value="partner"
                        checked={draft.ownerScope === 'partner'}
                        disabled={!mayChangeShared}
                        onChange={() => patchDraft({ ownerScope: 'partner' })}
                        data-testid="ticket-form-owner-partner"
                      />
                      {t('ticketFormsCard.allOrgsOption')} <span className="text-muted-foreground">{t('ticketFormsCard.partnerWideHint')}</span>
                    </label>
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="radio"
                        name="ticket-form-owner-scope"
                        value="organization"
                        checked={draft.ownerScope === 'organization'}
                        onChange={() => patchDraft({ ownerScope: 'organization' })}
                        data-testid="ticket-form-owner-org"
                      />
                      {t('ticketFormsCard.orgOnlyOption')}
                    </label>
                    {draft.ownerScope === 'organization' && (
                      <select
                        className={inputCls}
                        value={draft.orgId}
                        aria-label={t('ticketRouting.drawer.organization')}
                        onChange={(e) => patchDraft({ orgId: e.target.value })}
                        id="ticket-form-owner-org-select"
                        data-testid="ticket-form-owner-org-select"
                        {...wrongProps('ticket-form-owner-org-select')}
                      >
                        <option value="">{t('ticketFormsCard.selectOrgPlaceholder')}</option>
                        {orgs.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.name}
                          </option>
                        ))}
                      </select>
                    )}
                    {/* This testid is reused below in the partner-wide Visibility
                        fieldset (same string, both instances). That's unambiguous
                        for tests to target: ownerScope is XOR, so only one of the
                        two owner-scope sections ever renders at a time — never
                        both `ticket-form-orgs-error` nodes simultaneously. */}
                    {draft.ownerScope === 'organization' && orgsLoadFailed && (
                      <p role="alert" className="text-xs text-destructive" data-testid="ticket-form-orgs-error">
                        {t('ticketFormsCard.orgsLoadFailedNotice')}{' '}
                        <button
                          type="button"
                          onClick={() => void load()}
                          className="underline hover:text-foreground"
                          id="ticket-form-orgs-retry"
                          data-testid="ticket-form-orgs-retry"
                        >
                          {t('ticketFormsCard.retry')}
                        </button>
                      </p>
                    )}
                  </fieldset>
                )}

                {/* Org allowlist — partner-wide forms only (create with partner
                    scope, or editing a partner-wide row where orgId === null). */}
                {draft.ownerScope === 'partner' && (
                  <fieldset className="space-y-2 rounded-md border p-3" data-testid="ticket-form-visibility">
                    <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">{t('ticketFormsCard.visibilityLegend')}</legend>
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="h-4 w-4 rounded border"
                        checked={draft.limitOrgs}
                        onChange={(e) => patchDraft({ limitOrgs: e.target.checked })}
                        id="ticket-form-limit-orgs"
                        data-testid="ticket-form-limit-orgs"
                        {...wrongProps('ticket-form-limit-orgs')}
                      />
                      {t('ticketFormsCard.limitOrgsLabel')}
                    </label>
                    {draft.limitOrgs &&
                      (orgsLoadFailed ? (
                        <p role="alert" className="text-xs text-destructive" data-testid="ticket-form-orgs-error">
                          {t('ticketFormsCard.allowlistOrgsLoadFailedNotice')}{' '}
                          <button
                            type="button"
                            onClick={() => void load()}
                            className="underline hover:text-foreground"
                            id="ticket-form-orgs-retry"
                          data-testid="ticket-form-orgs-retry"
                          >
                            {t('ticketFormsCard.retry')}
                          </button>
                        </p>
                      ) : (
                        <div className="space-y-1" data-testid="ticket-form-visible-orgs">
                          {orgs.map((o) => (
                            <label key={o.id} className="flex items-center gap-2 text-sm">
                              <input
                                type="checkbox"
                                className="h-4 w-4 rounded border"
                                checked={draft.visibleOrgIds.includes(o.id)}
                                onChange={() => toggleVisibleOrg(o.id)}
                                data-testid={`ticket-form-visible-org-${o.id}`}
                              />
                              {o.name}
                            </label>
                          ))}
                        </div>
                      ))}
                  </fieldset>
                )}

                <div>
                  <label className="mb-1 block text-sm font-medium" htmlFor="ticket-form-name">
                    {t('ticketFormsCard.nameLabel')}
                  </label>
                  <input
                    id="ticket-form-name"
                    className={inputCls}
                    value={draft.name}
                    onChange={(e) => patchDraft({ name: e.target.value })}
                    data-testid="ticket-form-name"
                    {...wrongProps('ticket-form-name')}
                  />
                </div>

                <div>
                  <label className="mb-1 block text-sm font-medium" htmlFor="ticket-form-description">
                    {t('ticketFormsCard.descriptionLabel')} <span className="text-muted-foreground">{t('ticketFormsCard.optional')}</span>
                  </label>
                  <input
                    id="ticket-form-description"
                    className={inputCls}
                    value={draft.description}
                    onChange={(e) => patchDraft({ description: e.target.value })}
                    data-testid="ticket-form-description"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-sm font-medium" htmlFor="ticket-form-category">
                    {t('ticketFormsCard.categoryLabel')} <span className="text-muted-foreground">{t('ticketFormsCard.optional')}</span>
                  </label>
                  <select
                    id="ticket-form-category"
                    className={inputCls}
                    value={draft.categoryId}
                    onChange={(e) => patchDraft({ categoryId: e.target.value })}
                    data-testid="ticket-form-category"
                  >
                    <option value="">{t('ticketFormsCard.noCategoryOption')}</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-sm font-medium" htmlFor="ticket-form-title-template">
                    {t('ticketFormsCard.titleTemplateLabel')} <span className="text-muted-foreground">{t('ticketFormsCard.optional')}</span>
                  </label>
                  <input
                    id="ticket-form-title-template"
                    className={inputCls}
                    value={draft.titleTemplate}
                    onChange={(e) => patchDraft({ titleTemplate: e.target.value })}
                    data-testid="ticket-form-title-template"
                    {...wrongProps('ticket-form-title-template')}
                  />
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t('ticketFormsCard.titleTemplateHint', { syntax: '{{field_key}}' })}
                  </p>
                </div>

                <div>
                  <label className="mb-1 block text-sm font-medium" htmlFor="ticket-form-description-intro">
                    {t('ticketFormsCard.descriptionIntroLabel')} <span className="text-muted-foreground">{t('ticketFormsCard.optional')}</span>
                  </label>
                  <textarea
                    id="ticket-form-description-intro"
                    className={inputCls}
                    rows={2}
                    value={draft.descriptionIntro}
                    onChange={(e) => patchDraft({ descriptionIntro: e.target.value })}
                    data-testid="ticket-form-description-intro"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-sm font-medium" htmlFor="ticket-form-priority">
                    {t('ticketFormsCard.defaultPriorityLabel')} <span className="text-muted-foreground">{t('ticketFormsCard.optional')}</span>
                  </label>
                  <select
                    id="ticket-form-priority"
                    className={inputCls}
                    value={draft.defaultPriority}
                    onChange={(e) => patchDraft({ defaultPriority: e.target.value })}
                    data-testid="ticket-form-priority"
                  >
                    <option value="">{t('ticketFormsCard.noDefaultPriorityOption')}</option>
                    {PRIORITIES.map((p) => (
                      <option key={p} value={p}>
                        {t(/* i18n-dynamic */ `ticketFormsCard.priorityOptions.${p}`)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex flex-wrap gap-4">
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="h-4 w-4 rounded border"
                      checked={draft.showInPortal}
                      onChange={(e) => patchDraft({ showInPortal: e.target.checked })}
                      data-testid="ticket-form-portal"
                    />
                    {t('ticketFormsCard.showInPortal')}
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="h-4 w-4 rounded border"
                      checked={draft.isActive}
                      onChange={(e) => patchDraft({ isActive: e.target.checked })}
                      data-testid="ticket-form-active"
                    />
                    {t('ticketFormsCard.active')}
                  </label>
                </div>

                {/* Field editor */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold">{t('ticketFormsCard.fieldsHeading')}</h3>
                    <button
                      type="button"
                      onClick={addField}
                      className="rounded-md border px-2 py-1 text-xs"
                      id="ticket-form-field-add"
                      data-testid="ticket-form-field-add"
                    >
                      {t('ticketFormsCard.addField')}
                    </button>
                  </div>
                  {draft.fields.length === 0 && (
                    <p className="text-xs text-muted-foreground" data-testid="ticket-form-fields-empty">
                      {t('ticketFormsCard.noFieldsYet')}
                    </p>
                  )}
                  {draft.fields.map((f, i) => (
                    <div key={i} className="rounded-md border bg-background p-2" data-testid={`ticket-form-field-row-${i}`}>
                      <div className="flex items-center gap-2">
                        <input
                          className={inputCls}
                          placeholder={t('ticketFormsCard.fieldLabelPlaceholder')}
                          aria-label={t('rowAction', { action: t('ticketFormsCard.fieldLabelPlaceholder'), name: i + 1 })}
                          value={f.label}
                          onChange={(e) => patchField(i, { label: e.target.value })}
                          id={`ticket-form-field-label-${i}`}
                          data-testid={`ticket-form-field-label-${i}`}
                          {...wrongProps(`ticket-form-field-label-${i}`)}
                        />
                        <select
                          className="rounded-md border bg-background px-2 py-1.5 text-sm"
                          aria-label={t('rowAction', { action: t('ticketFormsCard.fieldTypeAriaLabel'), name: fieldName(i) })}
                          value={f.type}
                          onChange={(e) => patchField(i, { type: e.target.value as TicketFormFieldType })}
                          data-testid={`ticket-form-field-type-${i}`}
                        >
                          {TICKET_FORM_FIELD_TYPES.map((fieldType) => (
                            <option key={fieldType} value={fieldType}>
                              {t(/* i18n-dynamic */ `ticketFormsCard.fieldTypeOptions.${fieldType}`)}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <code className="text-xs text-muted-foreground" data-testid={`ticket-form-field-key-${i}`}>
                          {t('ticketFormsCard.keyLabel', { key: derivedKeys[i] })}
                        </code>
                        <div className="flex items-center gap-2 text-xs">
                          <label className="flex items-center gap-1">
                            <input
                              type="checkbox"
                              className="h-3.5 w-3.5 rounded border"
                              checked={f.required}
                              aria-label={t('rowAction', { action: t('ticketFormsCard.required'), name: fieldName(i) })}
                              onChange={(e) => patchField(i, { required: e.target.checked })}
                              data-testid={`ticket-form-field-required-${i}`}
                            />
                            {t('ticketFormsCard.required')}
                          </label>
                          <button
                            type="button"
                            onClick={() => moveField(i, -1)}
                            id={`ticket-form-field-up-${i}`}
                            // Not `disabled`, which would drop the focus of the one that moved there.
                            aria-disabled={i === 0}
                            className="rounded border px-1.5 py-0.5 aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
                            data-testid={`ticket-form-field-up-${i}`}
                            aria-label={t('rowAction', { action: t('ticketFormsCard.moveFieldUp'), name: fieldName(i) })}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            onClick={() => moveField(i, 1)}
                            id={`ticket-form-field-down-${i}`}
                            // Not `disabled`, which would drop the focus of the one that moved there.
                            aria-disabled={i === draft.fields.length - 1}
                            className="rounded border px-1.5 py-0.5 aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
                            data-testid={`ticket-form-field-down-${i}`}
                            aria-label={t('rowAction', { action: t('ticketFormsCard.moveFieldDown'), name: fieldName(i) })}
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            onClick={() => patchField(i, { expanded: !f.expanded })}
                            aria-expanded={f.expanded}
                            aria-label={t('rowAction', { action: f.expanded ? t('ticketFormsCard.less') : t('ticketFormsCard.more'), name: fieldName(i) })}
                            className="rounded border px-1.5 py-0.5"
                            data-testid={`ticket-form-field-expand-${i}`}
                          >
                            {f.expanded ? t('ticketFormsCard.less') : t('ticketFormsCard.more')}
                          </button>
                          <button
                            type="button"
                            onClick={() => removeField(i)}
                            aria-label={t('rowAction', { action: t('ticketFormsCard.remove'), name: fieldName(i) })}
                            className="rounded border px-1.5 py-0.5 text-destructive"
                            data-testid={`ticket-form-field-remove-${i}`}
                          >
                            {t('ticketFormsCard.remove')}
                          </button>
                        </div>
                      </div>
                      {f.expanded && (
                        <div className="mt-2 space-y-2">
                          <input
                            className={inputCls}
                            placeholder={t('ticketFormsCard.helpTextPlaceholder')}
                            aria-label={t('rowAction', { action: t('ticketFormsCard.helpTextPlaceholder'), name: fieldName(i) })}
                            value={f.helpText}
                            onChange={(e) => patchField(i, { helpText: e.target.value })}
                            data-testid={`ticket-form-field-help-${i}`}
                          />
                          <input
                            className={inputCls}
                            placeholder={t('ticketFormsCard.placeholderInputPlaceholder')}
                            aria-label={t('rowAction', { action: t('ticketFormsCard.placeholderInputPlaceholder'), name: fieldName(i) })}
                            value={f.placeholder}
                            onChange={(e) => patchField(i, { placeholder: e.target.value })}
                            data-testid={`ticket-form-field-placeholder-${i}`}
                          />
                          {f.type === 'select' && (
                            <textarea
                              className={inputCls}
                              rows={3}
                              placeholder={t('ticketFormsCard.optionsPlaceholder')}
                              aria-label={t('rowAction', { action: t('ticketFormsCard.optionsPlaceholder'), name: fieldName(i) })}
                              value={f.optionsText}
                              onChange={(e) => patchField(i, { optionsText: e.target.value })}
                              id={`ticket-form-field-options-${i}`}
                              data-testid={`ticket-form-field-options-${i}`}
                              {...wrongProps(`ticket-form-field-options-${i}`)}
                            />
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {/* Right column: live preview using the SHARED renderer */}
              <div className="space-y-2">
                <h3 className="text-sm font-semibold">{t('ticketFormsCard.previewHeading')}</h3>
                <div className="rounded-md border bg-background p-3" data-testid="ticket-form-preview">
                  {previewFields.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t('ticketFormsCard.previewEmpty')}</p>
                  ) : (
                    <TicketFormFields
                      fields={previewFields}
                      values={previewValues}
                      errors={{}}
                      onChange={(key, value) => setPreviewValues((v) => ({ ...v, [key]: value }))}
                    />
                  )}
                </div>
              </div>
            </div>
            </fieldset>
            </div>

            <div className="border-t px-5 py-4">
            {/* Always there, so a screen reader says what appears in it. */}
            <div role="alert" className="max-h-40 overflow-y-auto">
              {issues.list.length > 0 && (
                <ul key={issues.key} className="mb-3 list-inside list-disc text-xs text-destructive" id="ticket-form-issues" data-testid="ticket-form-issues">
                  {issues.list.map((msg, i) => (
                    <li key={i}>{msg}</li>
                  ))}
                </ul>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void save()}
                aria-disabled={saving}
                className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                data-testid="ticket-form-save"
              >
                {saving ? t('ticketFormsCard.saving') : t('ticketFormsCard.save')}
              </button>
              <button
                type="button"
                onClick={cancelEdit}
                aria-disabled={saving}
                className="rounded-md border px-3 py-1.5 text-sm aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                data-testid="ticket-form-cancel"
              >
                {t('ticketFormsCard.cancel')}
              </button>
            </div>
            </div>
          </Drawer>
        )}

        {error > 0 && (
          <div className="mb-3">
            <ReadFailed variant="warning" message={<span key={error}>{everRead ? t('common:stateParts.error.refreshFailed') : t('ticketFormsCard.loadFailed')}</span>} onRetry={load} testId="ticket-forms-error" retryTestId="ticket-forms-retry" />
          </div>
        )}
        {!everRead ? error === 0 && (
          <p className="text-center text-sm text-muted-foreground" data-testid="ticket-forms-loading">
            {t('ticketFormsCard.loading')}
          </p>
        ) : forms.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="ticket-forms-empty">
            {t('ticketFormsCard.emptyState')}
          </p>
        ) : (
          <SortedList rows={forms} testId="ticket-forms" inAddress={false} valueOf={{ name: (form) => form.name }} labels={{ name: t('common:labels.name') }}>
          {(rows) => <ul className="divide-y">
            {rows.map((form) => (
              <li
                key={form.id}
                className="flex items-start justify-between gap-3 py-2"
                data-testid={`ticket-form-row-${form.id}`}
                data-focus-row={form.id}
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    <span>{form.name}</span>
                    <OwnerOrgName orgId={form.orgId} testId={`ticket-form-org-${form.id}`} />
                    {form.orgId === null &&
                      (form.visibleOrgIds == null ? (
                        <span
                          className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
                          title={t('ticketFormsCard.allOrgsTooltip')}
                          data-testid={`ticket-form-all-orgs-${form.id}`}
                        >
                          <Layers className="h-3 w-3" />
                          {t('ticketFormsCard.allOrgsBadge')}
                        </span>
                      ) : (
                        <span
                          className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
                          title={t('ticketFormsCard.limitedOrgsTooltip')}
                          data-testid={`ticket-form-org-count-${form.id}`}
                        >
                          <Layers className="h-3 w-3" />
                          {t('ticketFormsCard.orgCount', { count: form.visibleOrgIds.length })}
                        </span>
                      ))}
                    {form.showInPortal && (
                      <span className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground">{t('ticketFormsCard.portalBadge')}</span>
                    )}
                    {!form.isActive && (
                      <span className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground">{t('ticketFormsCard.inactiveBadge')}</span>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {t('ticketFormsCard.fieldsCount', { count: form.fields.length })}
                    {form.categoryId
                      ? t('ticketFormsCard.categorySuffix', {
                          category: categories.find((c) => c.id === form.categoryId)?.name ?? t('ticketFormsCard.categoryFallback')
                        })
                      : ''}
                  </div>
                </div>
                {(form.orgId === null ? mayChangeShared : mayChange) && <div className="flex shrink-0 items-center gap-2 text-sm">
                  <button
                    type="button"
                    onClick={() => openEdit(form)}
                    data-focus-first=""
                    aria-label={t('rowAction', { action: t('ticketFormsCard.edit'), name: form.name })}
                    className="text-muted-foreground hover:text-foreground"
                    data-testid={`ticket-form-edit-${form.id}`}
                  >
                    {t('ticketFormsCard.edit')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeleting(form)}
                    aria-label={t('rowAction', { action: t('ticketFormsCard.delete'), name: form.name })}
                    className="text-muted-foreground hover:text-foreground"
                    data-testid={`ticket-form-delete-${form.id}`}
                  >
                    {t('ticketFormsCard.delete')}
                  </button>
                </div>}
              </li>
            ))}
          </ul>}
          </SortedList>
        )}
      </section>
      {discardDialog}
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => { if (!removing) setDeleting(null); }}
        onConfirm={() => { if (deleting) void remove(deleting); }}
        title={t('ticketFormsCard.deleteTitle')}
        message={t('ticketFormsCard.deleteMessage', { name: deleting?.name })}
        confirmLabel={t('ticketFormsCard.delete')}
        isLoading={removing}
        confirmTestId="ticket-form-delete-confirm"
        dialogTestId="ticket-form-delete-dialog"
      />
    </div>
  );
}
