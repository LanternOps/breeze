import '@/lib/i18n';
import { ReadOnlyNote, useMayChange } from './PermissionFieldset';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useRef, useState } from 'react';
import { variablesForContext } from '@breeze/shared';
import {
  listCannedResponses,
  createCannedResponse,
  updateCannedResponse,
  deleteCannedResponse,
  type CannedResponse,
} from '../../lib/ticketResponseTemplatesApi';
import Drawer from '../shared/Drawer';
import MissingFieldsHint from '../shared/MissingFieldsHint';
import ReadFailed from '../shared/ReadFailed';
import { useListFocus } from '../shared/list/useListFocus';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { SortedList } from './SortedList';
import { useDiscardGuard } from './useDiscardGuard';
import { useUnsavedForm } from './unsavedForms';

interface FormState {
  id: string | null; // null = creating a new one
  name: string;
  category: string;
  body: string;
}

const EMPTY_FORM: FormState = { id: null, name: '', category: '', body: '' };

export default function CannedResponsesCard() {
  const { t } = useTranslation('settings');
  const mayChange = useMayChange('tickets', 'write', { partnerWide: true });
  const [items, setItems] = useState<CannedResponse[]>([]);
  // False until the first answer: a list that is read again stays on screen.
  const [everRead, setEverRead] = useState(false);
  const [error, setError] = useState(false);
  const [form, setForm] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<CannedResponse | null>(null);
  const [removing, setRemoving] = useState(false);

  // Reads can overlap: only the latest one is shown.
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const read = await listCannedResponses().catch(() => null);
    if (seq !== loadSeq.current) return;
    if (read) {
      setItems(read);
      setEverRead(true);
    }
    setError(read === null);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // As the form was opened: only what differs from it can be lost.
  const opened = useRef<FormState | null>(null);
  const dirty = form !== null && JSON.stringify(form) !== JSON.stringify(opened.current);
  useUnsavedForm(dirty);
  // What takes the place of the open form once its text may go.
  const next = useRef<FormState | null>(null);
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty,
    busy: saving,
    onClose: () => {
      opened.current = next.current;
      setForm(next.current);
    },
  });
  const show = (target: FormState | null) => {
    // It is open already, with whatever was typed in it.
    if (form && target && form.id === target.id) return;
    next.current = target;
    requestClose();
  };
  const openNew = () => show({ ...EMPTY_FORM });
  const openEdit = (response: CannedResponse) =>
    show({ id: response.id, name: response.name, category: response.category ?? '', body: response.body });

  const save = useCallback(async () => {
    if (!form || !form.name.trim() || !form.body.trim() || saving) return;
    setSaving(true);
    try {
      const payload = {
        name: form.name.trim(),
        body: form.body,
        category: form.category.trim() ? form.category.trim() : null,
      };
      if (form.id !== null) {
        await updateCannedResponse(form.id, payload);
        // In the list before the form closes: an edit that is opened now starts from it.
        setItems((prev) => prev.map((item) => (item.id === form.id ? { ...item, ...payload } : item)));
      } else {
        await createCannedResponse(payload);
      }
      setForm(null);
      void load();
    } catch {
      // failure already surfaced via runAction toast; keep the form open
    } finally {
      setSaving(false);
    }
  }, [form, saving, load]);

  const remove = useCallback(
    async (id: string) => {
      setRemoving(true);
      try {
        await deleteCannedResponse(id);
        setDeleting(null);
        setItems((prev) => prev.filter((item) => item.id !== id));
        setForm((open) => (open?.id === id ? null : open));
        void load();
      } catch {
        // surfaced via runAction toast
      } finally {
        setRemoving(false);
      }
    },
    [load],
  );

  // After a delete the focus goes to the row that took the place.
  const root = useRef<HTMLDivElement>(null);
  useListFocus(root, t('cannedResponsesCard.cannedResponses'));
  const missing = form
    ? [...(form.name.trim() ? [] : [t('cannedResponsesCard.name')]), ...(form.body.trim() ? [] : [t('cannedResponsesCard.body')])]
    : [];

  return (
    <div ref={root} className="max-w-3xl" data-testid="canned-responses-card">
      <section className="rounded-lg border p-4">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold">{t('cannedResponsesCard.cannedResponses')}</h2>
            <p className="text-xs text-muted-foreground">
              {t('cannedResponsesCard.reusableReplyTemplatesWithMergeVariablesSharedAcrossAllO')}</p>
          </div>
          {mayChange && <button
            type="button"
            onClick={openNew}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white"
            data-testid="canned-response-new"
          >
            {t('cannedResponsesCard.new')}</button>}
        </div>
        <ReadOnlyNote allowed={mayChange} />

        {form && (
          <Drawer
            open
            onClose={() => show(null)}
            closeDisabled={saving}
            title={form.id === null ? t('cannedResponsesCard.newTitle') : t('cannedResponsesCard.editTitle')}
            width="max-w-xl"
            dataTestId="canned-response-form"
          >
          <div className="flex-1 overflow-y-auto px-5 py-4">
            <label className="text-xs font-medium" htmlFor="canned-response-name">
              {t('cannedResponsesCard.name')}</label>
            <input
              id="canned-response-name"
              type="text"
              value={form.name}
              disabled={saving}
              onChange={(e) => setForm((f) => (f ? { ...f, name: e.target.value } : f))}
              className="mt-0.5 mb-2 block w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
              data-testid="canned-response-name"
            />

            <label className="text-xs font-medium" htmlFor="canned-response-category">
              {t('cannedResponsesCard.category')}<span className="text-muted-foreground">{t('cannedResponsesCard.optional')}</span>
            </label>
            <input
              id="canned-response-category"
              type="text"
              value={form.category}
              disabled={saving}
              onChange={(e) => setForm((f) => (f ? { ...f, category: e.target.value } : f))}
              className="mt-0.5 mb-2 block w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
              data-testid="canned-response-category"
            />

            <label className="text-xs font-medium" htmlFor="canned-response-body">
              {t('cannedResponsesCard.body')}</label>
            <textarea
              id="canned-response-body"
              value={form.body}
              disabled={saving}
              onChange={(e) => setForm((f) => (f ? { ...f, body: e.target.value } : f))}
              rows={8}
              className="mt-0.5 block w-full resize-y rounded-md border bg-background px-2.5 py-1.5 text-sm"
              data-testid="canned-response-body"
            />

            <div className="mt-1.5 flex flex-wrap items-center gap-1">
              <span className="text-xs text-muted-foreground">{t('cannedResponsesCard.insert')}</span>
              {variablesForContext('canned').map((v) => (
                <button
                  key={v.key}
                  type="button"
                  disabled={saving}
                  onClick={() => setForm((f) => (f ? { ...f, body: `${f.body}{{${v.key}}}` } : f))}
                  className="rounded border px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
                  data-testid={`canned-response-var-${v.key}`}
                  title={v.label}
                >
                  {v.label}
                </button>
              ))}
            </div>

          </div>
          <div className="space-y-3 border-t px-5 py-4">
            <MissingFieldsHint id="canned-response-missing" fields={missing} />
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void save()}
                aria-disabled={saving || missing.length > 0}
                aria-describedby={missing.length > 0 ? 'canned-response-missing' : undefined}
                className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                data-testid="canned-response-save"
              >
                {saving ? t('cannedResponsesCard.saving') : t('cannedResponsesCard.save')}
              </button>
              <button
                type="button"
                onClick={() => show(null)}
                aria-disabled={saving}
                className="rounded-md border px-3 py-1.5 text-sm aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                data-testid="canned-response-cancel"
              >
                {t('cannedResponsesCard.cancel')}</button>
            </div>
          </div>
          </Drawer>
        )}

        {everRead && error && (
          <div className="mb-3">
            <ReadFailed variant="warning" message={t('common:stateParts.error.refreshFailed')} onRetry={load} testId="canned-responses-error" />
          </div>
        )}
        {!everRead && !error ? (
          <p className="text-center text-sm text-muted-foreground" data-testid="canned-responses-loading">
            {t('cannedResponsesCard.loading')}</p>
        ) : !everRead ? (
          <p role="alert" className="text-center text-sm text-muted-foreground" data-testid="canned-responses-error">
            {t('cannedResponsesCard.failedToLoadCannedResponses')}{' '}
            <button type="button" onClick={() => void load()} className="underline hover:text-foreground">
              {t('cannedResponsesCard.retry')}</button>
          </p>
        ) : items.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="canned-responses-empty">
            {t('cannedResponsesCard.noCannedResponsesYetCreateOneToSpeedUpReplies')}</p>
        ) : (
          <SortedList rows={items} testId="canned-responses" inAddress={false}
            valueOf={{ name: (item) => item.name, category: (item) => item.category }}
            labels={{ name: t('cannedResponsesCard.name'), category: t('cannedResponsesCard.category') }}>
          {(rows) => <ul className="divide-y">
            {rows.map((response) => (
              <li key={response.id} className="flex items-start justify-between gap-3 py-2" data-testid={`canned-response-row-${response.id}`} data-focus-row={response.id}>
                <div className="min-w-0">
                  <div className="text-sm font-medium">
                    {response.category ? <span className="text-muted-foreground">{response.category} · </span> : null}
                    {response.name}
                  </div>
                  <div className="truncate text-xs text-muted-foreground">{response.body}</div>
                </div>
                {mayChange && <div className="flex shrink-0 items-center gap-2 text-sm">
                  <button
                    type="button"
                    onClick={() => openEdit(response)}
                    data-focus-first=""
                    aria-label={t('rowAction', { action: t('cannedResponsesCard.edit'), name: response.name })}
                    className="text-muted-foreground hover:text-foreground"
                    data-testid={`canned-response-edit-${response.id}`}
                  >
                    {t('cannedResponsesCard.edit')}</button>
                  <button
                    type="button"
                    onClick={() => setDeleting(response)}
                    aria-label={t('rowAction', { action: t('cannedResponsesCard.delete'), name: response.name })}
                    className="text-muted-foreground hover:text-foreground"
                    data-testid={`canned-response-delete-${response.id}`}
                  >
                    {t('cannedResponsesCard.delete')}</button>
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
        onConfirm={() => { if (deleting) void remove(deleting.id); }}
        title={t('cannedResponsesCard.deleteTitle')}
        message={t('cannedResponsesCard.deleteMessage', { name: deleting?.name })}
        confirmLabel={t('cannedResponsesCard.delete')}
        isLoading={removing}
        confirmTestId="canned-response-delete-confirm"
        dialogTestId="canned-response-delete-dialog"
      />
    </div>
  );
}
