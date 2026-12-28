import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, FileText, Plus, Trash2, Upload } from 'lucide-react';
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
 */

type LoadState = { failed: true; message: string } | OrgDocument[] | null;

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
  const [state, setState] = useState<LoadState>(null);
  const [categoryParam, setCategory] = useHashParam('documents.category');
  const category = ORG_DOCUMENT_CATEGORIES.find((c) => c === categoryParam) ?? '';
  const [supersededParam, setSupersededParam] = useHashParam('documents.superseded');
  const includeSuperseded = supersededParam === '1';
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
        // The message is NOT translated here: `t` is not a stable identity, and
        // depending on it would make `load` change on every render and the
        // effect below refetch in a loop. Render translates the fallback.
        return { failed: true, message: err instanceof ActionError && err.message ? err.message : '' };
      }),
    );
    if (result === undefined) return;
    setState(result);
  }, [latest, orgFetch, orgId, category, includeSuperseded]);

  useEffect(() => { void load(); }, [load]);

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
    ? (rows.find((row) => row.id === form.target.id) ?? form.target).portalVisible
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
    void load();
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
      await load();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: tr('errors.uploadFailed') });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const { ask, changing, dialog } = useDocumentQuestion({ orgId, orgName, orgFetch, tr, friendly, reload: load });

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
            <span className="mb-1 block text-muted-foreground">{tr('form.file')}</span>
            <input
              type="file"
              name="file"
              data-testid="org-document-file"
              accept="application/pdf,image/jpeg,image/png,image/webp"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              required
            />
            <p className="mt-1 text-xs text-muted-foreground">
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

      {state === null && <p className="text-sm text-muted-foreground">{tr('title')}…</p>}

      {state !== null && !Array.isArray(state) && (
        <p className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm" data-testid="org-documents-error">
          {state.message || tr('loadFailed')}
        </p>
      )}

      {Array.isArray(state) && state.length === 0 && (
        <p className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="org-documents-empty">
          {category ? tr('emptyFiltered') : tr('empty')}
          {libraryEmpty && portalDocumentsOn && (
            <span className="mt-2 block" data-testid="org-documents-empty-portal-hint">
              {tr('emptyPortalHint')}
            </span>
          )}
        </p>
      )}

      {Array.isArray(state) && state.length > 0 && (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full text-sm" data-testid="org-documents-table">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{tr('column.title')}</th>
                <th className="px-3 py-2">{tr('column.category')}</th>
                <th className="px-3 py-2">{tr('column.size')}</th>
                <th className="px-3 py-2">{tr('column.uploaded')}</th>
                <th className="px-3 py-2">{tr('column.portal')}</th>
                <th className="px-3 py-2">{tr('column.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const superseded = row.supersededByDocumentId !== null;
                return (
                  <tr key={row.id} className="border-t" data-testid={`org-document-row-${row.id}`}>
                    <td className="px-3 py-2">
                      <span className="inline-flex items-center gap-2">
                        <FileText className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                        <span>{row.title}</span>
                        {superseded && (
                          <span
                            className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground"
                            data-testid={`org-document-superseded-${row.id}`}
                          >
                            {tr('badge.superseded')}
                          </span>
                        )}
                      </span>
                      {row.description && <p className="text-xs text-muted-foreground">{row.description}</p>}
                    </td>
                    <td className="px-3 py-2">{tr(`category.${row.category}`)}</td>
                    <td className="px-3 py-2">{formatBytes(row.byteSize)}</td>
                    <td className="px-3 py-2">{formatDate(row.createdAt)}</td>
                    <td className="px-3 py-2">
                      {mayWrite ? (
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
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs"
                          data-testid={`org-document-download-${row.id}`}
                          onClick={() => void download(row)}
                        >
                          <Download className="h-3.5 w-3.5" aria-hidden="true" />
                          {tr('download')}
                        </button>
                        {!superseded && mayWrite && (
                          <button
                            type="button"
                            className="rounded-md border px-2 py-1 text-xs"
                            data-testid={`org-document-replace-${row.id}`}
                            onClick={() => openForm({ mode: 'replace', target: row })}
                          >
                            {tr('replace')}
                          </button>
                        )}
                        {!superseded && mayWrite && (
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs text-destructive disabled:opacity-50"
                            data-testid={`org-document-delete-${row.id}`}
                            disabled={changing}
                            onClick={() => ask('delete', row)}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            {tr('delete')}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {dialog}
    </div>
  );
}
