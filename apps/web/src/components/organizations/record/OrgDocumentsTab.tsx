import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Plus, Upload } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  listOrgDocuments,
  orgDocumentContentPath,
  replaceOrgDocument,
  uploadOrgDocument,
  ORG_DOCUMENT_CATEGORIES,
  type OrgDocument,
  type OrgDocumentCategory,
} from '@/lib/api/orgDocuments';
import { formatDate } from '@/lib/dateTimeFormat';
import { ActionError, runAction } from '@/lib/runAction';
import { useScopeChange } from '@/hooks/useScopeChange';
import { showToast } from '@/components/shared/Toast';
import { ObjectList, type ListColumn, type ObjectAction } from '@/components/shared/list';
import { NoMatchState, loadErrorFromThrown, type LoadError } from '@/components/shared/states';
import { useLatest, type OrgFetch } from './orgRecordFetch';
import { usePermissions } from '@/lib/permissions';
import { useHashParam } from '@/lib/useHashParam';
import { useDocumentQuestion } from './useDocumentQuestion';

/**
 * The organization record's Documents tab (#5573 W03): the org's document
 * library — runbooks, baselines, policies, exports and delivery evidence.
 *
 * Every request goes through the record's `orgFetch`, so the tab is pinned to
 * the org in the URL rather than to the OrgSwitcher (orgRecordFetch.ts), and
 * every mutation goes through `runAction` so success and failure are always
 * visible. Bytes are never a plain link: the content route needs the auth
 * header, so Download fetches it and hands the browser a blob URL.
 *
 * The list shows CURRENT versions; "Show earlier versions" adds superseded
 * ones, which stay downloadable (delivery evidence pins an exact version) but
 * can no longer be replaced or deleted — those act on the current version.
 *
 * The library is read whole, so the shared list sorts and pages it here; its
 * keys (`documents.sort`, `documents.page`) stand beside the tab's own two.
 */

type LoadState = { failed: LoadError } | OrgDocument[] | null;

/** The answer of the last read, with the category and version choice it was asked for. */
type Answer = { choice: string; state: LoadState };

/** An open upload form: a brand-new document, or a replacement for one. */
type FormState = { mode: 'upload' } | { mode: 'replace'; target: OrgDocument } | null;

/** The portal box once the person changed it: what they chose, and the mark the document had then. */
type PortalChoice = { visible: boolean; was: boolean };

const UPLOAD_ERROR_KEYS: Record<string, string> = {
  FILE_TOO_LARGE: 'errors.tooLarge',
  UNSUPPORTED_DOCUMENT_TYPE: 'errors.unsupportedType',
  STORAGE_UNAVAILABLE: 'errors.storageUnavailable',
  NOT_HEAD: 'errors.notHead',
  EMPTY_FILE: 'errors.emptyFile',
};

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function OrgDocumentsTab({ orgId, orgName, orgFetch }: { orgId: string; orgName: string; orgFetch: OrgFetch }) {
  const { t } = useTranslation('organizations');
  const [categoryParam, setCategory] = useHashParam('documents.category');
  const category = ORG_DOCUMENT_CATEGORIES.find((c) => c === categoryParam) ?? '';
  const [supersededParam, setSupersededParam] = useHashParam('documents.superseded');
  const includeSuperseded = supersededParam === '1';
  const choice = `${category}:${includeSuperseded}`;
  const [answer, setAnswer] = useState<Answer>({ choice, state: null });
  // An answer to another choice says nothing about this one: that is still being read.
  const state = answer.choice === choice ? answer.state : null;
  const [form, setForm] = useState<FormState>(null);
  const { can } = usePermissions();
  // Every change to the library (upload, replace, delete, the portal mark) asks for this one.
  const mayWrite = can('documents', 'write');
  const [fields, setFields] = useState<{ title: string; description: string; category: OrgDocumentCategory }>({
    title: '', description: '', category: 'other',
  });
  const [portalChoice, setPortalChoice] = useState<PortalChoice | null>(null);
  const [portalChanged, setPortalChanged] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const formRef = useRef(form);
  formRef.current = form;
  const latest = useLatest<LoadState>();
  useScopeChange(() => setForm(null));

  /** Every key in this tab lives under one namespace prefix. */
  const tr = useCallback(
    (key: string, vars?: Record<string, unknown>) => t(/* i18n-dynamic */ `orgRecord.documents.${key}`, vars ?? {}),
    [t],
  );

  const load = useCallback(async () => {
    const result = await latest.run(
      listOrgDocuments(orgFetch, orgId, {
        category: category || undefined,
        includeSuperseded,
      }).catch((err: unknown): LoadState => {
        console.error('[OrgDocumentsTab] failed to load documents', err);
        // Null for an ended session, which the auth redirect handles.
        const failed = loadErrorFromThrown(err);
        return failed && { failed };
      }),
    );
    if (result === undefined) return;
    setAnswer({ choice, state: result });
  }, [latest, orgFetch, orgId, category, includeSuperseded, choice]);

  useEffect(() => { void load(); }, [load]);

  // A change can end after another category was chosen: what is read again is the choice of then.
  const loadRef = useRef(load);
  loadRef.current = load;
  const reload = useCallback(() => loadRef.current(), []);

  // #9350: the empty state says documents must be marked Visible in portal to
  // appear there — but only when portal Documents is actually on. Looked up
  // lazily (only for an empty, unfiltered library) so a populated tab keeps its
  // single request, and a failed lookup simply omits the hint.
  const [portalDocumentsOn, setPortalDocumentsOn] = useState(false);
  const libraryEmpty = Array.isArray(state) && state.length === 0 && !category;
  useEffect(() => {
    if (!libraryEmpty) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await orgFetch(`/orgs/organizations/${orgId}/portal-settings`);
        if (!res.ok) {
          console.warn('[OrgDocumentsTab] portal settings lookup failed', res.status);
          return;
        }
        const body = await res.json();
        if (!cancelled) setPortalDocumentsOn(body?.data?.enableDocuments === true);
      } catch (err) {
        console.warn('[OrgDocumentsTab] portal settings lookup failed', err);
      }
    })();
    return () => { cancelled = true; };
  }, [libraryEmpty, orgFetch, orgId]);

  const friendly = useCallback((code: string) => {
    const key = UPLOAD_ERROR_KEYS[code];
    return key ? tr(key) : undefined;
  }, [tr]);

  /** Open the form for a new document, or for replacing `target` (whose
   *  metadata pre-fills the fields, since omitted fields are inherited). */
  const openForm = (next: Exclude<FormState, null>) => {
    const source = next.mode === 'replace' ? next.target : null;
    setFields({
      title: source?.title ?? '',
      description: source?.description ?? '',
      category: source?.category ?? 'other',
    });
    setPortalChoice(null);
    setPortalChanged(false);
    setFile(null);
    setForm(next);
  };

  const rows = Array.isArray(state) ? state : [];
  /** The mark the replaced document has now, not the one it had when the form opened. */
  const portalNow = form?.mode === 'replace'
    ? ((Array.isArray(answer.state) ? answer.state : []).find((row) => row.id === form.target.id) ?? form.target).portalVisible
    : false;

  /**
   * Whether the replaced document still has the mark it had when the person
   * changed the box. If not, the form says so and nothing is sent.
   */
  const portalChoiceHolds = async (target: OrgDocument, choice: PortalChoice): Promise<boolean> => {
    let present: OrgDocument | undefined;
    try {
      present = (await listOrgDocuments(orgFetch, orgId, { includeSuperseded: true })).find((row) => row.id === target.id);
    } catch (err) {
      console.error('[OrgDocumentsTab] failed to read the document before the replacement', err);
      showToast({ type: 'error', message: tr('form.portalNotRead') });
      return false;
    }
    // A document that is gone is the server's to refuse.
    if (!present || present.portalVisible === choice.was) return true;
    setPortalChoice({ ...choice, was: present.portalVisible });
    setPortalChanged(true);
    void reload();
    return false;
  };

  const submitDocument = async () => {
    if (!form || busyRef.current) return;
    if (!file || file.size === 0) {
      showToast({ type: 'error', message: tr('errors.emptyFile') });
      return;
    }
    // Built by hand rather than `new FormData(formEl)`: the body must carry
    // exactly the fields the API validates, and nothing else.
    const data = new FormData();
    data.append('file', file);
    if (fields.title.trim()) data.append('title', fields.title.trim());
    if (fields.description.trim()) data.append('description', fields.description.trim());
    data.append('category', fields.category);
    // A replacement keeps the document's present mark unless the box was changed here.
    if (form.mode === 'upload') data.append('portalVisible', portalChoice?.visible ? 'true' : 'false');
    else if (portalChoice) data.append('portalVisible', portalChoice.visible ? 'true' : 'false');
    busyRef.current = true;
    setBusy(true);
    try {
      if (form.mode === 'replace' && portalChoice) {
        const holds = await portalChoiceHolds(form.target, portalChoice);
        // Cancelled, or the organization at the top changed, during the read.
        if (!holds || formRef.current !== form) return;
      }
      await runAction({
        // FormData carries its own multipart boundary — never set Content-Type.
        request: () => (form.mode === 'replace'
          ? replaceOrgDocument(orgFetch, orgId, form.target.id, data)
          : uploadOrgDocument(orgFetch, orgId, data)),
        errorFallback: tr('errors.uploadFailed'),
        successMessage: tr(form.mode === 'replace' ? 'toast.replaced' : 'toast.uploaded'),
        friendly,
      });
      setForm(null);
      setFile(null);
      await reload();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: tr('errors.uploadFailed') });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const { ask, changing, dialog } = useDocumentQuestion({ orgId, orgName, orgFetch, tr, friendly, reload });

  const download = async (row: OrgDocument) => {
    try {
      const res = await orgFetch(orgDocumentContentPath(orgId, row.id));
      if (!res.ok) throw new Error(`status ${res.status}`);
      const url = URL.createObjectURL(await res.blob());
      window.open(url, '_blank', 'noopener');
      // The new tab holds its own reference; release ours on the next tick.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      console.error('[OrgDocumentsTab] download failed', err);
      showToast({ type: 'error', message: tr('errors.downloadFailed') });
    }
  };

  const columns = useMemo<ListColumn<OrgDocument>[]>(
    () => [
      {
        id: 'title',
        label: tr('column.title'),
        cell: (row) => (
          <div className="min-w-0">
            <span className="inline-flex max-w-full flex-wrap items-center gap-2">
              <FileText className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{row.title}</span>
              {row.supersededByDocumentId !== null && (
                <span
                  className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground"
                  data-testid={`org-document-superseded-${row.id}`}
                >
                  {tr('badge.superseded')}
                </span>
              )}
            </span>
            {row.description && <p className="text-xs [overflow-wrap:anywhere] font-normal text-muted-foreground">{row.description}</p>}
          </div>
        ),
        sortKey: 'title',
        exportValue: (row) => row.title,
        locked: true,
        card: 'title',
      },
      {
        id: 'category',
        label: tr('column.category'),
        cell: (row) => tr(`category.${row.category}`),
        sortKey: 'category',
        exportValue: (row) => tr(`category.${row.category}`),
      },
      {
        id: 'size',
        label: tr('column.size'),
        cell: (row) => formatBytes(row.byteSize),
        sortKey: 'size',
        exportValue: (row) => row.byteSize,
        align: 'right',
      },
      {
        id: 'uploaded',
        label: tr('column.uploaded'),
        cell: (row) => formatDate(row.createdAt),
        sortKey: 'uploaded',
        exportValue: (row) => Date.parse(row.createdAt),
      },
      {
        id: 'portal',
        label: tr('column.portal'),
        cell: (row) =>
          mayWrite ? (
            <input
              type="checkbox"
              data-testid={`org-document-portal-${row.id}`}
              aria-label={tr('form.portalVisible')}
              checked={row.portalVisible}
              disabled={changing}
              onChange={() => ask(row.portalVisible ? 'hide' : 'show', row)}
            />
          ) : (
            <span data-testid={`org-document-portal-text-${row.id}`}>
              {row.portalVisible ? t('common:labels.yes') : t('common:labels.no')}
            </span>
          ),
        sortKey: 'portal',
        exportValue: (row) => (row.portalVisible ? 1 : 0),
      },
    ],
    // `ask` is new on every render and reads nothing of the render it is of.
    [tr, t, mayWrite, changing],
  );

  /** A row's action, on the row the list named. */
  const onRow = (act: (row: OrgDocument) => void | Promise<void>): ObjectAction<OrgDocument, unknown>['run'] => async (targets) => {
    const row = targets.mode === 'ids' ? rows.find((r) => r.id === targets.ids[0]) : undefined;
    if (row) await act(row);
  };
  const isCurrent = (row: OrgDocument) => row.supersededByDocumentId === null;
  const actions: ObjectAction<OrgDocument, unknown>[] = [
    { id: 'download', label: tr('download'), primary: true, surfaces: ['row'], appliesTo: () => true, run: onRow(download) },
    ...(mayWrite
      ? [
          { id: 'replace', label: tr('replace'), surfaces: ['row'], visibleFor: isCurrent, appliesTo: () => true, run: onRow((row) => openForm({ mode: 'replace', target: row })) },
          {
            id: 'delete',
            label: tr('delete'),
            surfaces: ['row'],
            visibleFor: isCurrent,
            appliesTo: () => (changing ? { reason: t('common:states.saving') } : true),
            confirm: 'destructive',
            run: onRow((row) => ask('delete', row)),
          },
        ] satisfies ObjectAction<OrgDocument, unknown>[]
      : []),
  ];

  return (
    <div className="space-y-4" data-testid="org-documents-tab">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{tr('title')}</h2>
          <p className="text-sm text-muted-foreground">{tr('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            className="rounded-md border bg-background px-2 py-1 text-sm"
            data-testid="org-documents-category-filter"
            aria-label={tr('column.category')}
            value={category}
            onChange={(e) => setCategory(e.target.value)}
          >
            <option value="">{tr('filter.all')}</option>
            {ORG_DOCUMENT_CATEGORIES.map((c) => (
              <option key={c} value={c}>{tr(`category.${c}`)}</option>
            ))}
          </select>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              data-testid="org-documents-show-superseded"
              checked={includeSuperseded}
              onChange={(e) => setSupersededParam(e.target.checked ? '1' : '')}
            />
            {tr('showSuperseded')}
          </label>
          {mayWrite && <button
            type="button"
            className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground"
            data-testid="org-documents-upload-open"
            onClick={() => openForm({ mode: 'upload' })}
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {tr('upload')}
          </button>}
        </div>
      </div>

      {form && (
        <form
          className="space-y-3 rounded-lg border bg-card p-4"
          data-testid="org-document-form"
          onSubmit={(e) => { e.preventDefault(); void submitDocument(); }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm">
              <span className="mb-1 block text-muted-foreground">{tr('form.title')}</span>
              <input
                className="w-full rounded-md border bg-background px-2 py-1"
                name="title"
                data-testid="org-document-title"
                value={fields.title}
                onChange={(e) => setFields((f) => ({ ...f, title: e.target.value }))}
                maxLength={200}
                required={form.mode === 'upload'}
              />
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-muted-foreground">{tr('form.category')}</span>
              <select
                className="w-full rounded-md border bg-background px-2 py-1"
                name="category"
                data-testid="org-document-category"
                value={fields.category}
                onChange={(e) => setFields((f) => ({ ...f, category: e.target.value as OrgDocumentCategory }))}
              >
                {ORG_DOCUMENT_CATEGORIES.map((c) => (
                  <option key={c} value={c}>{tr(`category.${c}`)}</option>
                ))}
              </select>
            </label>
          </div>
          <label className="block text-sm">
            <span className="mb-1 block text-muted-foreground">{tr('form.description')}</span>
            <textarea
              className="w-full rounded-md border bg-background px-2 py-1"
              name="description"
              data-testid="org-document-description"
              rows={2}
              maxLength={4000}
              value={fields.description}
              onChange={(e) => setFields((f) => ({ ...f, description: e.target.value }))}
            />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              name="portalVisible"
              data-testid="org-document-portal-visible"
              checked={portalChoice?.visible ?? portalNow}
              onChange={(e) => {
                const visible = e.target.checked;
                const was = portalChoice?.was ?? portalNow;
                // Set back to what the document has: not a change, unless the form just asked about it.
                setPortalChoice(visible === was && !portalChanged ? null : { visible, was });
              }}
            />
            {tr('form.portalVisible')}
          </label>
          {portalChanged && portalChoice && (
            <p role="alert" data-testid="org-document-portal-changed" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
              {tr(portalChoice.was ? 'form.portalNowVisible' : 'form.portalNowHidden')}
            </p>
          )}
          <div className="text-sm">
            <label htmlFor="org-document-file" className="mb-1 block text-muted-foreground">{tr('form.file')}</label>
            <input
              id="org-document-file"
              type="file"
              name="file"
              aria-describedby="org-document-file-hint"
              data-testid="org-document-file"
              accept="application/pdf,image/jpeg,image/png,image/webp"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              required
            />
            <p id="org-document-file-hint" className="mt-1 text-xs text-muted-foreground">
              {form.mode === 'replace' ? tr('form.replaceHint') : tr('form.fileHint')}
            </p>
          </div>
          <div className="flex gap-2">
            <button
              // The click handler is the one path that submits: `onSubmit`
              // alone covers Enter-in-a-field, but not every environment
              // dispatches submit from a button click.
              type="submit"
              className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-60"
              data-testid="org-document-submit"
              disabled={busy}
              onClick={(e) => { e.preventDefault(); void submitDocument(); }}
            >
              <Upload className="h-4 w-4" aria-hidden="true" />
              {busy ? tr('uploading') : tr(form.mode === 'replace' ? 'replace' : 'upload')}
            </button>
            <button
              type="button"
              className="rounded-md border px-3 py-1.5 text-sm"
              data-testid="org-document-cancel"
              onClick={() => setForm(null)}
            >
              {tr('cancel')}
            </button>
          </div>
        </form>
      )}

      <ObjectList<OrgDocument>
        listId="organizations.documents"
        hashPrefix="documents"
        label={tr('title')}
        object={t('common:stateParts.objects.documents')}
        columns={columns}
        defaultColumns={['title', 'category', 'size', 'uploaded', 'portal']}
        source={{
          kind: 'static',
          rows,
          loading: state === null,
          error: state !== null && !Array.isArray(state) ? state.failed : null,
          onRetry: () => { setAnswer({ choice, state: null }); void load(); },
        }}
        // Another category or version choice is another set of rows: back to page one.
        narrowKey={choice}
        getRowId={(row) => row.id}
        getRowLabel={(row) => row.title}
        rowSelection={false}
        actions={actions}
        states={{
          empty: category ? (
            <NoMatchState
              object={t('common:stateParts.objects.documents')}
              onClearFilters={() => setCategory('')}
              testId="org-documents-no-match"
              clearTestId="org-documents-clear-category"
            />
          ) : (
            <p className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="org-documents-empty">
              {tr('empty')}
              {portalDocumentsOn && (
                <span className="mt-2 block" data-testid="org-documents-empty-portal-hint">
                  {tr('emptyPortalHint')}
                </span>
              )}
            </p>
          ),
        }}
        testId="org-documents"
      />

      {dialog}
    </div>
  );
}
