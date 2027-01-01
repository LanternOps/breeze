import React, { useEffect, useRef, useState } from 'react';
import { TELEMETRY_CONTROL_IDS, type TelemetryControlId } from '@breeze/shared';
import { withBase } from '@/lib/basePath';
import { cn } from '@/lib/utils';
import {
  changedTrustDraftFields,
  trustEditorApi,
  type PortalTrustDraftFields,
  type PortalTrustPageDraft,
} from '@/lib/trustEditorApi';
import { BTN_DANGER, BTN_PRIMARY, BTN_SECONDARY, CHECKBOX, INPUT, LINK, Notice, type MarkTone } from '@/components/portal/ui';
import { controlCopy } from './trustPageFormat';
import { draftText, mergeTrustDraft, type TrustDraftMark, type TrustTextField } from './trustDraftMerge';

/**
 * Trust Center W3d: the customer org admin's editor for part of the trust page
 * draft. Five fields, a preview and a withdrawal. There is deliberately no
 * Publish: the MSP publishes (with MFA and the customer's attestation), so a
 * saved change reaches the public page only on the MSP's next publish.
 *
 * The provider edits the same draft. Whatever version comes back, the customer's own unsaved changes stay on top of it
 * (trustDraftMerge.ts): `loaded` is the version they are compared with, `form` is what the customer sees.
 */

type Message = { tone: MarkTone; text: string; testId: string };

const NO_CHANGES: Message = { tone: 'neutral', text: 'No changes to save.', testId: 'trust-editor-nochange' };
const SAVED: Message = { tone: 'success', text: 'Saved. The public page shows these changes once your provider publishes them.', testId: 'trust-editor-saved' };

const fieldsOf = (p: PortalTrustPageDraft): PortalTrustDraftFields => ({
  securityContactEmail: p.securityContactEmail,
  websiteUrl: p.websiteUrl,
  hiddenControlIds: [...p.hiddenControlIds],
  showPercentages: p.showPercentages,
  showDeviceCount: p.showDeviceCount,
});

const TEXT_FIELD_IDS: Record<TrustTextField, string> = {
  securityContactEmail: 'trust-editor-email',
  websiteUrl: 'trust-editor-website',
};

/** True when a save got no answer that says what happened to it: it may have arrived. */
const answerLost = (res: { statusCode?: number }) => res.statusCode === undefined || res.statusCode >= 500 || res.statusCode < 300;

/** Marks a field that now shows the provider's newer value. The control it belongs to names it as its description. */
function ProviderMark({ id, className }: { id: string; className?: string }) {
  return (
    <span id={`${id}-changed`} data-testid={`${id}-changed`} className={cn('mt-1 block text-xs font-medium text-muted-foreground', className)}>
      Changed by your provider
    </span>
  );
}

/** Both changed the same field: the provider's value beside the customer's, and the choice between them. */
function ProviderConflict({ id, label, theirs, disabled, onKeep, onTake }: {
  id: string; label: string; theirs: string | null; disabled: boolean; onKeep: () => void; onTake: () => void;
}) {
  return (
    <Notice
      tone="warning"
      role="group"
      aria-label={`${label}: changed by you and by your provider`}
      className="mt-2"
      id={`${id}-theirs`}
      data-testid={`${id}-theirs`}
      action={
        <>
          <button type="button" className={BTN_SECONDARY} disabled={disabled} onClick={onKeep} data-testid={`${id}-keep`}>Keep mine</button>
          <button type="button" className={BTN_SECONDARY} disabled={disabled} onClick={onTake} data-testid={`${id}-take`}>Use my provider’s</button>
        </>
      }
    >
      <p>Your provider changed this to: <strong className="break-words">{theirs ?? '(empty)'}</strong></p>
    </Notice>
  );
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
}

export function TrustPageEditor({ initialPage, orgName }: { initialPage: PortalTrustPageDraft; orgName: string }) {
  const [loaded, setLoaded] = useState<PortalTrustPageDraft>(initialPage);
  const [form, setForm] = useState<PortalTrustDraftFields>(() => fieldsOf(initialPage));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmName, setConfirmName] = useState('');

  const [marks, setMarks] = useState<TrustDraftMark[]>([]);
  const [conflicts, setConflicts] = useState<TrustTextField[]>([]);
  // Patches sent without an answer since the last version we read.
  const unconfirmed = useRef<Partial<PortalTrustDraftFields>[]>([]);
  // The fields stay open while a request runs, so an answer must meet what the form holds by then.
  const latestForm = useRef(form);
  useEffect(() => { latestForm.current = form; }, [form]);
  // Save sits at the foot of the page; on a phone its result would otherwise appear out of sight. Somebody who is
  // typing keeps the focus (the message is announced anyway), and "choose" goes to the field it is about.
  const messageRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (message && message.testId !== 'trust-editor-choose' && !(document.activeElement instanceof HTMLInputElement)) messageRef.current?.focus();
  }, [message]);

  /** Takes over a newer version and puts the customer's unsaved changes back on top. */
  const rebase = (page: PortalTrustPageDraft) => {
    const fresh = fieldsOf(page);
    const merge = mergeTrustDraft(fieldsOf(loaded), latestForm.current, fresh, unconfirmed.current);
    unconfirmed.current = [];
    const open = [
      ...merge.conflicts,
      // Not chosen yet, and still different: the question stays.
      ...conflicts.filter((f) => !merge.conflicts.includes(f) && draftText(merge.form[f]) !== draftText(fresh[f])),
    ];
    const marked = [...new Set([...marks, ...merge.providerChanged])];
    setLoaded(page);
    setForm(merge.form);
    setConflicts(open);
    setMarks(marked);
    return { open, marked, unsaved: Object.keys(changedTrustDraftFields(fresh, merge.form)).length > 0 };
  };
  const decide = (field: TrustTextField, take: boolean) => {
    if (take) update({ [field]: loaded[field] });
    const left = conflicts.filter((f) => f !== field);
    setConflicts(left);
    if (left.length === 0 && message?.testId === 'trust-editor-choose') setMessage(null);
    document.getElementById(TEXT_FIELD_IDS[field])?.focus();
  };
  const update = (patch: Partial<PortalTrustDraftFields>) => setForm((f) => ({ ...f, ...patch }));
  const toggleHidden = (id: TelemetryControlId, hidden: boolean) =>
    update({ hiddenControlIds: hidden ? [...form.hiddenControlIds.filter((x) => x !== id), id] : form.hiddenControlIds.filter((x) => x !== id) });

  /** Reads the current version, puts the customer's changes back on top and says what there is to do. */
  const readNewVersion = async (upToDate: Message) => {
    // Someone (usually the provider) saved or published since this page loaded.
    const fresh = await trustEditorApi.get();
    const freshPage = fresh.data?.data.page;
    if (!freshPage) {
      // The form and the old revision stay: the next save is refused the same way and reads the version again.
      setMessage({ tone: 'destructive', text: 'We could not load the current version of this page. Your changes are still here; save again in a moment.', testId: 'trust-editor-error' });
      return;
    }
    const { open, marked, unsaved } = rebase(freshPage);
    if (!unsaved && marked.length === 0) {
      // Nothing is left to send, for example because an earlier save whose answer was lost had arrived after all.
      setMessage(upToDate);
      return;
    }
    const next = open.length > 0
      ? 'Your changes are kept. Where you both changed the same field, choose which version to keep, then save again.'
      : unsaved
        ? 'Your changes are kept. Review the page and save again.'
        : 'Your own changes are already saved. The marked fields show what your provider changed.';
    setMessage({ tone: 'warning', text: `This page was changed while you were editing it. ${next}`, testId: 'trust-editor-conflict' });
  };

  const save = async () => {
    if (busy) return;
    const changes = changedTrustDraftFields(fieldsOf(loaded), form);
    if (Object.keys(changes).length === 0) {
      if (unconfirmed.current.length === 0) {
        setMessage(NO_CHANGES);
        return;
      }
      // Undone after a save without an answer: if that save arrived, undoing it is a change to save.
      setBusy(true);
      try {
        await readNewVersion(NO_CHANGES);
      } finally {
        setBusy(false);
      }
      return;
    }
    if (conflicts.length > 0) {
      setMessage({ tone: 'warning', text: 'You and your provider changed the same field. Choose which version to keep, then save again.', testId: 'trust-editor-choose' });
      document.getElementById(TEXT_FIELD_IDS[conflicts[0]])?.focus();
      return;
    }
    setBusy(true);
    setMessage(null);
    const sent = form;
    try {
      const res = await trustEditorApi.save({ expectedRevision: loaded.publicationRevision, ...changes });
      if (res.statusCode === 409 && res.code === 'REVISION_MISMATCH') {
        await readNewVersion(SAVED);
        return;
      }
      const page = res.data?.data?.page;
      if (page) {
        // Only what was typed since the request left stays on top of the saved version.
        const rest = mergeTrustDraft(sent, latestForm.current, fieldsOf(page)).form;
        unconfirmed.current = [];
        setLoaded(page);
        setForm(rest);
        setMarks([]);
        const later = Object.keys(changedTrustDraftFields(fieldsOf(page), rest)).length > 0;
        setMessage(later ? { ...SAVED, text: `${SAVED.text} What you changed after that is not saved yet.` } : SAVED);
        return;
      }
      if (answerLost(res)) {
        unconfirmed.current.push(changes);
        setMessage({ tone: 'destructive', text: 'We could not confirm that your changes were saved. They are still here; save again in a moment.', testId: 'trust-editor-error' });
        return;
      }
      setMessage({ tone: 'destructive', text: res.error ?? 'We could not save your changes. Try again in a moment.', testId: 'trust-editor-error' });
    } finally {
      setBusy(false);
    }
  };

  const preview = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await trustEditorApi.previewToken();
      const path = res.data?.data.previewPath;
      if (!path) {
        setMessage({ tone: 'destructive', text: res.error ?? 'We could not open a preview. Try again in a moment.', testId: 'trust-editor-error' });
        return;
      }
      const url = withBase(path);
      setPreviewPath(url);
      globalThis.open?.(url, '_blank', 'noopener,noreferrer');
    } finally {
      setBusy(false);
    }
  };

  // The org name is the confirmation phrase; if the profile could not supply one, a fixed word stands in so
  // withdrawal is never impossible.
  const confirmPhrase = orgName.trim() || 'UNPUBLISH';
  const nameMatches = confirmName.trim() === confirmPhrase;
  const unpublish = async () => {
    if (busy || !nameMatches) return;
    setBusy(true);
    try {
      const res = await trustEditorApi.unpublish();
      const page = res.data?.data.page;
      if (page) {
        rebase(page);
        setConfirmOpen(false);
        setConfirmName('');
        setMessage(res.data?.data.changed === false
          ? { tone: 'neutral', text: 'This page was already not public, so there was nothing to withdraw.', testId: 'trust-editor-already-withdrawn' }
          : { tone: 'success', text: 'Withdrawn. Your trust page is not published any more; your provider can publish it again.', testId: 'trust-editor-withdrawn' });
        return;
      }
      setMessage({ tone: 'destructive', text: res.error ?? 'We could not withdraw the page. Try again in a moment.', testId: 'trust-editor-error' });
    } finally {
      setBusy(false);
    }
  };

  /** Marked only while the field still shows what the provider put there. */
  const marked = (mark: TrustDraftMark) => marks.includes(mark) && (
    mark.startsWith('control:')
      ? form.hiddenControlIds.includes(mark.slice(8)) === loaded.hiddenControlIds.includes(mark.slice(8))
      : form[mark as keyof PortalTrustDraftFields] === loaded[mark as keyof PortalTrustDraftFields]
  );
  /** What stands under a text field, and the id the field names as its description. */
  const textNote = (field: TrustTextField, label: string) => {
    const id = TEXT_FIELD_IDS[field];
    if (conflicts.includes(field)) {
      return {
        describedBy: `${id}-theirs`,
        note: <ProviderConflict id={id} label={label} theirs={loaded[field]} disabled={busy} onKeep={() => decide(field, false)} onTake={() => decide(field, true)} />,
      };
    }
    return marked(field) ? { describedBy: `${id}-changed`, note: <ProviderMark id={id} /> } : { describedBy: undefined, note: null };
  };
  const emailNote = textNote('securityContactEmail', 'Security contact email');
  const websiteNote = textNote('websiteUrl', 'Website');

  return (
    <div className="space-y-8" data-testid="trust-page-editor">
      <section className="space-y-2 text-sm text-muted-foreground">
        <p>
          Your provider publishes your changes. What you save here is a draft: the public trust page shows it after your provider
          reviews and publishes it.
        </p>
        <p data-testid="trust-editor-status">
          {loaded.publishedAt ? (
            <>
              Status: published on {formatDate(loaded.publishedAt)}.{' '}
              {loaded.publicPath && (
                <a className={LINK} href={withBase(loaded.publicPath)} target="_blank" rel="noopener noreferrer" data-testid="trust-editor-public-link">
                  View the public page
                </a>
              )}
            </>
          ) : (
            'Status: not public.'
          )}
        </p>
      </section>

      {message && (
        <div ref={messageRef} tabIndex={-1} className="focus:outline-none">
          <Notice tone={message.tone} data-testid={message.testId}>{message.text}</Notice>
        </div>
      )}

      <section className="space-y-4">
        <h2 className="text-lg font-semibold text-foreground">Contact details</h2>
        <div>
          <label htmlFor="trust-editor-email" className="text-sm font-medium text-foreground">Security contact email</label>
          <input
            id="trust-editor-email"
            type="email"
            maxLength={320}
            className={INPUT}
            value={form.securityContactEmail ?? ''}
            onChange={(e) => update({ securityContactEmail: e.target.value })}
            aria-describedby={emailNote.describedBy}
            data-testid="trust-editor-email"
          />
          {emailNote.note}
        </div>
        <div>
          <label htmlFor="trust-editor-website" className="text-sm font-medium text-foreground">Website</label>
          <input
            id="trust-editor-website"
            type="url"
            placeholder="https://"
            className={INPUT}
            value={form.websiteUrl ?? ''}
            onChange={(e) => update({ websiteUrl: e.target.value })}
            aria-describedby={websiteNote.describedBy}
            data-testid="trust-editor-website"
          />
          {websiteNote.note}
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-foreground">What the page shows</h2>
        <label className="flex items-start gap-3 text-sm text-foreground">
          <input
            type="checkbox"
            className={CHECKBOX}
            checked={form.showPercentages}
            onChange={(e) => update({ showPercentages: e.target.checked })}
            aria-describedby={marked('showPercentages') ? 'trust-editor-show-percentages-changed' : undefined}
            data-testid="trust-editor-show-percentages"
          />
          <span>Show coverage percentages</span>
        </label>
        {marked('showPercentages') && <ProviderMark id="trust-editor-show-percentages" className="ml-8" />}
        <label className="flex items-start gap-3 text-sm text-foreground">
          <input
            type="checkbox"
            className={CHECKBOX}
            checked={form.showDeviceCount}
            onChange={(e) => update({ showDeviceCount: e.target.checked })}
            aria-describedby={marked('showDeviceCount') ? 'trust-editor-show-device-count-changed' : undefined}
            data-testid="trust-editor-show-device-count"
          />
          <span>Show the number of devices</span>
        </label>
        {marked('showDeviceCount') && <ProviderMark id="trust-editor-show-device-count" className="ml-8" />}
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-foreground">Hidden controls</h2>
        <p className="text-sm text-muted-foreground">A hidden control does not appear on the public page.</p>
        <ul className="grid gap-2 sm:grid-cols-2">
          {TELEMETRY_CONTROL_IDS.map((id) => (
            <li key={id}>
              <label className="flex items-start gap-3 text-sm text-foreground">
                <input
                  type="checkbox"
                  className={CHECKBOX}
                  checked={form.hiddenControlIds.includes(id)}
                  onChange={(e) => toggleHidden(id, e.target.checked)}
                  aria-describedby={marked(`control:${id}`) ? `trust-editor-hide-${id}-changed` : undefined}
                  data-testid={`trust-editor-hide-${id}`}
                />
                <span>Hide “{controlCopy(id).title}”</span>
              </label>
              {marked(`control:${id}`) && <ProviderMark id={`trust-editor-hide-${id}`} className="ml-8" />}
            </li>
          ))}
        </ul>
      </section>

      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={BTN_PRIMARY} onClick={() => void save()} disabled={busy} data-testid="trust-editor-save">
          Save changes
        </button>
        <button type="button" className={BTN_SECONDARY} onClick={() => void preview()} disabled={busy} data-testid="trust-editor-preview">
          Preview
        </button>
        {previewPath && (
          <a className={LINK} href={previewPath} target="_blank" rel="noopener noreferrer" data-testid="trust-editor-preview-link">
            Open the preview
          </a>
        )}
      </div>

      {loaded.publishedAt && (
        <section className="space-y-3 border-t border-border pt-6">
          <h2 className="text-lg font-semibold text-foreground">Withdraw the page</h2>
          <p className="text-sm text-muted-foreground">
            Unpublishing takes the public page down at once. Only your provider can publish it again.
          </p>
          {!confirmOpen ? (
            <button type="button" className={BTN_SECONDARY} onClick={() => setConfirmOpen(true)} disabled={busy} data-testid="trust-editor-unpublish">
              Unpublish this page
            </button>
          ) : (
            <div className="space-y-3">
              <label htmlFor="trust-editor-unpublish-name" className="block text-sm font-medium text-foreground">
                Type {confirmPhrase} to confirm
              </label>
              <input
                id="trust-editor-unpublish-name"
                className={INPUT}
                value={confirmName}
                onChange={(e) => setConfirmName(e.target.value)}
                autoComplete="off"
                data-testid="trust-editor-unpublish-name"
              />
              <div className="flex flex-wrap gap-3">
                <button type="button" className={BTN_DANGER} onClick={() => void unpublish()} disabled={busy || !nameMatches} data-testid="trust-editor-unpublish-confirm">
                  Unpublish now
                </button>
                <button
                  type="button"
                  className={BTN_SECONDARY}
                  onClick={() => { setConfirmOpen(false); setConfirmName(''); }}
                  data-testid="trust-editor-unpublish-cancel"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
