import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Upload } from 'lucide-react';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { ActionError, runAction } from '../../lib/runAction';
import { reportActionError } from '../../lib/reportActionError';
import { isUnknownOutcome, requireApiAnswer } from '../../lib/unknownOutcome';
import { fetchWithAuth } from '../../stores/auth';
import { throwIfNotOk } from '@/lib/httpError';
import { friendlyFetchError } from '@/lib/utils';
import { strippedTagsFrom } from '../../lib/richTextWarnings';
import { showToast } from '../shared/Toast';
import { StatusPill } from '../billing/shared/StatusPill';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { CHIP_TONE } from '../shared/chipTones';
import { EntityLink } from '../shared/EntityLink';
import { PageHeader } from '../shared/PageHeader';
import { ScopeBadge } from '../shared/ScopeBadge';
import ReadFailed from '../shared/ReadFailed';
import { ErrorState } from '../shared/states/ErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import RichTextEditor from '../common/RichTextEditor';
import {
  getContractTemplate,
  getTemplateUsage,
  archiveContractTemplate,
  restoreContractTemplate,
  updateContractTemplate,
  createTemplateVersion,
  uploadTemplateVersion,
  publishTemplateVersion,
  detectVariables,
  AUTO_CONTRACT_VARIABLES,
  type ContractTemplateDetail,
  type TemplateVersionSummary,
  type TemplateUsage,
} from '../../lib/api/contractTemplates';
import AgreementText from './AgreementText';
import ArchiveTemplateDialog from './ArchiveTemplateDialog';
import TemplateVersionDialog from './TemplateVersionDialog';
import TemplateDetailsDialog from './TemplateDetailsDialog';
import { useMayWriteTemplate } from './useMayWriteTemplate';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { writeHashFlag } from '@/lib/hashFlag';
import { useHashState } from '@/lib/useHashState';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePageItemName } from '../layout/usePageItemName';
import { useUnsavedGuard } from '../settings/partnerSettings/useUnsavedGuard';
import { isEmptyHtml } from '../../lib/isEmptyHtml';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

// Illustrative values used only for the live preview pane — never sent anywhere.
const SAMPLE_VALUES: Record<string, string> = {
  'client.name': 'Acme Corporation',
  'client.address': '123 Market St, San Francisco, CA',
  'seller.name': 'Your MSP, Inc.',
  'quote.number': 'Q-1042',
  'quote.title': 'Managed IT Services',
  'totals.one_time': '$1,500.00',
  'totals.monthly': '$850.00',
  'totals.annual': '$10,200.00',
  'totals.total': '$11,700.00',
  'dates.effective': 'Jan 1, 2026',
  'dates.expiry': 'Dec 31, 2026',
};

interface Props {
  templateId: string;
}

/** The agreement-template editor at /agreements/templates/:id (spec §6).
 *
 *  Moved from components/contracts/TemplateEditor.tsx. `onClose` is gone: the
 *  editor is its own route now, so Back is a real link and archiving navigates
 *  rather than calling back up into a parent that no longer exists. */
export default function AgreementTemplateEditor({ templateId }: Props) {
  const { t } = useTranslation('billing');
  return (
    <StateRegion label={t('contracts.templateEditor.regionLabel')}>
      <TemplateEditorBody key={templateId} templateId={templateId} />
    </StateRegion>
  );
}

function TemplateEditorBody({ templateId }: Props) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [detail, setDetail] = useState<ContractTemplateDetail | null>(null);
  usePageItemName(detail?.name);
  const [loading, setLoading] = useState(true);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [failure, setError] = useState<unknown>();
  const error = failure === undefined ? undefined : friendlyFetchError(failure, t('contracts.templateEditor.loadError'));
  const [body, setBody] = useState('');
  // `#preview=1`: the preview in place of the editor. The text being typed stays in `body`.
  const [showPreview, setShowPreview] = useHashState(false, (hash) => parseHashGrammar(hash, []).params.preview?.[0] === '1');
  const togglePreview = () => {
    setShowPreview(!showPreview);
    writeHashFlag('preview', !showPreview);
  };
  const [busy, setBusy] = useState(false);
  const [newVersionConfirmOpen, setNewVersionConfirmOpen] = useState(false);
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  // The draft that the publish question names; the request takes this id.
  const [publishAskedFor, setPublishAskedFor] = useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  // `#version=<id>`: the version that is open for reading, beside the editor's own text.
  const [openVersionId, setOpenVersionId] = useHashState<string | null>(null, (hash) => parseHashGrammar(hash, []).params.version?.[0]);
  const openVersion = (id: string) => {
    setOpenVersionId(id);
    window.location.hash = writeHashKeys(window.location.hash, { version: [id] }, []);
  };
  const closeVersion = () => {
    setOpenVersionId(null);
    const { pathname, search, hash } = window.location;
    replaceUrl(`${pathname}${search}${writeHashKeys(hash, { version: null }, [])}`);
  };
  const [ownerName, setOwnerName] = useState<string>();
  const [archivedNow, setArchivedNow] = useState(false);
  // Spec §6 reciprocal link. Decoration: a failed fetch renders NO line at all —
  // a wrong or em-dashed count in a header that also feeds an archive
  // confirmation is worse than no count. The question itself reads its own.
  const [usage, setUsage] = useState<TemplateUsage | null>(null);
  // The body value we last seeded from the server. `body !== lastLoaded` means the
  // user has typed un-saved changes — used to guard the re-seed in load() and to
  // block Publish (which would publish the OLD stored draft while silently
  // destroying the typed buffer).
  const lastLoaded = useRef('');
  // Only the answer to the newest read counts, and none that a change (a save, a
  // publish, an upload) has overtaken: it would bring back the versions from before.
  const loadSeqRef = useRef(0);
  const readingRef = useRef(false);
  // Counts what the person does to the text: a read that started before it may
  // renew the versions, but not the text.
  const editsRef = useRef(0);
  const editBody = (next: string | ((cur: string) => string)) => {
    editsRef.current += 1;
    setBody(next);
  };

  // The editor stays on the page while the template is read again, and an earlier
  // error stays until a read succeeds: until then the versions may be old.
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const edits = editsRef.current;
    readingRef.current = true;
    try {
      setLoading(true);
      const res = await getContractTemplate(templateId);
      if (res.status === 401) return UNAUTHORIZED();
      throwIfNotOk(res);
      const payload = (await res.json().catch(() => null)) as { data: ContractTemplateDetail } | null;
      if (seq !== loadSeqRef.current) return;
      if (!payload) throw new SyntaxError('the answer held no template');
      setError(undefined);
      setDetail(payload.data);
      // Seed the editing buffer from the newest authored version's body — but only
      // when the user hasn't diverged from what we last loaded. publish()/upload()
      // both call load(); an unconditional re-seed would irrecoverably wipe typed,
      // un-saved contract text. After a save `lastLoaded` is the text that was sent, so
      // the sanitizer-normalized body from the server takes its place and `dirty`
      // clears, unless the user went on typing meanwhile.
      const latestAuthored = payload.data.versions.find((v) => v.sourceType === 'authored' && v.bodyHtml);
      const seed = latestAuthored?.bodyHtml ?? '';
      // Capture the previously-loaded value BEFORE mutating the ref: the functional
      // setState updater runs after this async continuation, so comparing against
      // `lastLoaded.current` directly would read the already-updated `seed`.
      const previouslyLoaded = lastLoaded.current;
      lastLoaded.current = seed;
      const untouched = edits === editsRef.current;
      setBody((cur) => (untouched && cur === previouslyLoaded ? seed : cur));
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err);
    } finally {
      if (seq === loadSeqRef.current) {
        readingRef.current = false;
        setLoading(false);
      }
    }
  }, [templateId, stableT]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    // try/catch around the whole body: a synchronously-throwing (or stubbed)
    // client must not produce an unhandled rejection from a decorative effect.
    void (async () => {
      try {
        const res = await getTemplateUsage(templateId);
        if (!res?.ok) return;                     // usage is decoration; a failure is silent
        const body = (await res.json().catch(() => null)) as { data?: TemplateUsage } | null;
        if (!cancelled && body?.data) setUsage(body.data);
      } catch {
        // usage stays unknown; the archive confirm says so rather than "0"
      }
    })();
    return () => { cancelled = true; };
  }, [templateId]);

  // Whose template it is. The badge says "one organization" also when the name
  // cannot be read, so a failure needs no message of its own.
  const ownerOrgId = detail?.orgId ?? null;
  useEffect(() => {
    if (!ownerOrgId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetchWithAuth(`/orgs/organizations/${ownerOrgId}`);
        const org = res.ok ? ((await res.json().catch(() => null)) as { name?: string } | null) : null;
        if (!cancelled && org?.name) setOwnerName(org.name);
      } catch {
        // the badge stays without the name
      }
    })();
    return () => { cancelled = true; };
  }, [ownerOrgId]);

  // The text was begun with "New version", so it comes from no saved version.
  const [startedEmpty, setStartedEmpty] = useState(false);
  const busyRef = useRef(false);
  /** Runs one change at a time (a second press before the page draws sends
   *  nothing). Without an answer it says so and reads the template again. A read
   *  that is still running is dropped, and made good when the change is refused. */
  const change = async (failed: string, run: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const overtaken = readingRef.current;
    loadSeqRef.current += 1;
    try {
      await run();
    } catch (err) {
      if (reportActionError(err, failed) || overtaken) await load();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const confirmArchive = () => {
    setArchiveConfirmOpen(false);
    return change(t('contracts.templatesTab.archiveError'), async () => {
      await runAction({
        request: () => archiveContractTemplate(templateId),
        errorFallback: t('contracts.templatesTab.archiveError'),
        successMessage: t('contracts.templatesTab.archiveSuccess'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      setArchivedNow(true);
    });
  };

  const restore = () => change(t('contracts.templatesTab.restoreError'), async () => {
    await runAction({
      request: () => restoreContractTemplate(templateId),
      errorFallback: t('contracts.templatesTab.restoreError'),
      successMessage: t('contracts.templatesTab.restoreSuccess', { name: detail?.name ?? '' }),
      suppressErrorToast: isUnknownOutcome,
      parseSuccess: requireApiAnswer,
      onUnauthorized: UNAUTHORIZED,
    }).catch((err: unknown) => {
      // Restored in the meantime: the refusal was said, and the page is read again.
      if (!(err instanceof ActionError && err.status === 409)) throw err;
    });
    await load();
  });

  const archived = detail?.status === 'archived';
  // Without the right to change this template it is a page to read: the server refuses every change.
  const mayWrite = useMayWriteTemplate();
  const canWrite = detail !== null && mayWrite(detail);
  const canEdit = canWrite && !archived;
  // Un-saved edits in the body buffer. Publishing while dirty would publish the
  // previously-stored draft, not what's on screen — block it and prompt a save.
  const dirty = body !== lastLoaded.current;
  // The versions on screen could not be read again: a newer one may hold the text
  // in the editor, so none of these may be published.
  const stale = error !== undefined;
  // An empty editor holds no text to lose, and the archive dialog has already asked.
  const hasText = useMemo(() => !isEmptyHtml(body), [body]);
  const losesText = dirty && hasText;
  // A link can ask for the preview of a template without a text; a reader has nothing to go back to then.
  const previewing = showPreview && (canWrite || hasText);
  useUnsavedGuard(losesText && !archivedNow, t('contracts.templateEditor.unsavedConfirm'));
  // In an effect, so that the guard has let go before the page is left.
  useEffect(() => { if (archivedNow) void navigateTo('/agreements/templates'); }, [archivedNow]);
  const variables = useMemo(() => detectVariables(body), [body]);
  const manualVariables = useMemo(() => variables.filter((v) => v.kind === 'manual'), [variables]);

  // "New version" empties the editor. It always says so first: the text on the
  // screen leaves it, and what was not saved is lost.
  const confirmNewVersion = () => {
    editBody('');
    setStartedEmpty(true);
    setNewVersionConfirmOpen(false);
  };

  const bodyVersion = detail?.versions.find((v) => v.sourceType === 'authored' && v.bodyHtml);
  // What the text in the editor is, and what saving does with it.
  const bodySource = !hasText
    ? t('contracts.templateEditor.bodySource.empty')
    : bodyVersion && !(startedEmpty && dirty)
      ? t('contracts.templateEditor.bodySource.version', { number: bodyVersion.versionNumber })
      : t('contracts.templateEditor.bodySource.new');

  // Only a draft that this page still shows can be asked about.
  const versionToPublish = stale || dirty
    ? undefined
    : detail?.versions.find((v) => v.id === publishAskedFor && v.status === 'draft');
  const inUse = detail?.versions
    .filter((v) => v.status === 'published')
    .reduce<TemplateVersionSummary | undefined>((top, v) => (!top || v.versionNumber > top.versionNumber ? v : top), undefined);
  const publishMessage = (): string => {
    if (!detail || !versionToPublish) return '';
    const names = { name: detail.name, number: versionToPublish.versionNumber, current: inUse?.versionNumber };
    if (!inUse) return t('agreements.templateEditor.publishConfirm.first', names);
    return versionToPublish.versionNumber > inUse.versionNumber
      ? t('agreements.templateEditor.publishConfirm.replaces', names)
      : t('agreements.templateEditor.publishConfirm.older', names);
  };

  const insertVariable = (name: string) => {
    // RichTextEditor is controlled via value/onChange with no cursor API, so a
    // chip appends the token as a new paragraph; the author moves it as needed.
    editBody((prev) => `${prev}<p>{{${name}}}</p>`);
  };

  const saveDraft = async () => {
    if (!body.trim()) {
      showToast({ message: t('contracts.templateEditor.emptyBody'), type: 'error' });
      return;
    }
    await change(t('contracts.templateEditor.saveError'), async () => {
      await runAction({
        request: () => createTemplateVersion(templateId, { bodyHtml: body }),
        errorFallback: t('contracts.templateEditor.saveError'),
        suppressErrorToast: isUnknownOutcome,
        onUnauthorized: UNAUTHORIZED,
        // The version saves either way, but a plain "Saved" over content the
        // rich-text subset had to discard is exactly the silent loss #3520 is
        // about — and this body becomes an executed legal document. Warn
        // INSTEAD of the success toast so the removal can't be read as clean.
        parseSuccess: (d) => {
          const tags = strippedTagsFrom(requireApiAnswer(d));
          showToast(tags.length > 0
            ? { type: 'warning', message: t('contracts.templateEditor.warnings.markupRemoved', { tags: tags.join(', ') }) }
            : { type: 'success', message: t('contracts.templateEditor.saveSuccess') });
          return d;
        },
      });
      // Stored now: also when the read below fails, this text is no longer unsaved.
      lastLoaded.current = body;
      setStartedEmpty(false);
      await load();
    });
  };

  const onUploadFile = async (file: File) => {
    await change(t('contracts.templateEditor.uploadError'), async () => {
      await runAction({
        request: () => uploadTemplateVersion(templateId, file),
        errorFallback: t('contracts.templateEditor.uploadError'),
        successMessage: t('contracts.templateEditor.uploadSuccess'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      await load();
    });
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const publish = async (versionId: string) => {
    if (stale || dirty) return;
    await change(t('contracts.templateEditor.publishError'), async () => {
      await runAction({
        request: () => publishTemplateVersion(templateId, versionId),
        errorFallback: t('contracts.templateEditor.publishError'),
        successMessage: t('contracts.templateEditor.publishSuccess'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      await load();
    });
  };

  const saveDetails = (details: { name: string; description: string }) =>
    change(t('agreements.templateEditor.details.error'), async () => {
      await runAction({
        request: () => updateContractTemplate(templateId, details),
        errorFallback: t('agreements.templateEditor.details.error'),
        successMessage: t('agreements.templateEditor.details.success'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      setDetailsOpen(false);
      await load();
    });

  const previewHtml = useMemo(() => {
    return body.replace(/\{\{\s*([a-z][a-z0-9_.]*)\s*\}\}/g, (_m, name: string) => SAMPLE_VALUES[name] ?? `[${name}]`);
  }, [body]);

  if (loading && !detail) {
    return (
      <div className="flex items-center justify-center py-16" data-state-loading="" data-testid="contract-template-editor-loading">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    );
  }

  if (!detail) {
    return (
      <ErrorState testId="contract-template-editor-error" title={error ?? t('contracts.templateEditor.loadError')} onRetry={() => void load()} />
    );
  }

  return (
    <div className="space-y-4" data-testid="agreement-template-editor">
      {error && (
        <div id="agreement-template-stale">
          <ReadFailed variant="warning" testId="agreement-template-stale" message={t('contracts.templateEditor.stale')} onRetry={() => load()} />
        </div>
      )}
      <div className="space-y-1">
        <a
          href="/agreements/templates"
          data-testid="agreement-template-editor-back"
          className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground hover:underline"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {t('agreements.templateEditor.backToTemplates')}
        </a>
        <PageHeader
          title={detail.name}
          badge={
            <StatusPill
              role={archived ? 'neutral' : 'success'}
              label={t(/* i18n-dynamic */ `contracts.templatesTab.status.${detail.status}`)}
            />
          }
          description={
            <span className="flex flex-wrap items-center gap-2">
              <span className="inline-flex flex-wrap items-center gap-1.5 text-xs" data-testid="agreement-template-owner">
                {detail.orgId === null ? (
                  <span className={`inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 font-medium ${CHIP_TONE.info}`}>
                    {t('contracts.templatesTab.allOrgs')}
                  </span>
                ) : (
                  <>
                    <ScopeBadge
                      orgId={detail.orgId}
                      partnerId={detail.partnerId}
                      isSystem={false}
                      orgName={t('agreements.templateEditor.oneOrganization')}
                    />
                    {ownerName && <EntityLink kind="org" id={detail.orgId} name={ownerName} tone="muted" />}
                  </>
                )}
              </span>
              {usage && (
                <span className="text-xs text-muted-foreground" data-testid="agreement-template-usage">
                  {t('agreements.templateEditor.usage', { quotes: usage.quoteCount, signed: usage.signedCount })}
                </span>
              )}
            </span>
          }
          actions={<>
          {archived && canWrite && (
            <button
              type="button"
              onClick={() => void restore()}
              disabled={busy}
              data-testid="agreement-template-restore"
              className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-60"
            >
              {t('contracts.templatesTab.restore')}
            </button>
          )}
          {canEdit && (
            <>
              <button
                type="button"
                onClick={() => setDetailsOpen(true)}
                data-testid="agreement-template-edit-details"
                className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
              >
                {t('agreements.templateEditor.details.title')}
              </button>
              <button
                type="button"
                onClick={() => setNewVersionConfirmOpen(true)}
                data-testid="template-add-version-btn"
                className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
              >
                {t('contracts.templateEditor.newVersion')}
              </button>
              <button
                type="button"
                onClick={() => setArchiveConfirmOpen(true)}
                // One change runs at a time: a question answered during another would do nothing.
                disabled={busy}
                data-testid="agreement-template-archive"
                className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-60"
              >
                {t('contracts.templatesTab.archive')}
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                data-testid="template-upload-btn"
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-60"
              >
                <Upload className="h-4 w-4" />
                {t('contracts.templateEditor.uploadPdf')}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="application/pdf"
                className="hidden"
                data-testid="template-upload-input"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void onUploadFile(file);
                }}
              />
            </>
          )}
          </>}
        />
      </div>

      {detail.description && <p className="text-sm text-muted-foreground" data-testid="agreement-template-description">{detail.description}</p>}

      {/* It speaks of restoring; the status beside the name says it to everybody. */}
      {archived && canWrite && (
        <div
          className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-300"
          data-testid="template-archived-notice"
        >
          {t('contracts.templateEditor.archivedNotice')}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[220px_1fr_220px]">
        {/* Version history */}
        <aside className="space-y-2" data-testid="template-version-history">
          <h3 className="text-xs font-semibold uppercase text-muted-foreground">
            {t('contracts.templateEditor.versions')}
          </h3>
          {detail.versions.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('contracts.templateEditor.noVersions')}</p>
          ) : (
            <ul className="space-y-1">
              {detail.versions.map((v: TemplateVersionSummary) => (
                <li
                  key={v.id}
                  data-testid="template-version-row"
                  className="rounded-md border px-2 py-1.5 text-xs"
                >
                  <div className="flex items-center justify-between">
                    <button
                      type="button"
                      onClick={() => openVersion(v.id)}
                      aria-label={t('agreements.templateEditor.version.open', { number: v.versionNumber })}
                      data-testid={`template-version-open-${v.id}`}
                      className="min-h-6 rounded-sm font-medium underline underline-offset-4 decoration-border hover:decoration-current focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {t('contracts.templateEditor.versionNumber', { number: v.versionNumber })}
                    </button>
                    <StatusPill
                      role={v.status === 'published' ? 'success' : 'neutral'}
                      label={t(/* i18n-dynamic */ `contracts.templateEditor.versionStatus.${v.status}`)}
                    />
                  </div>
                  <div className="mt-0.5 text-muted-foreground">
                    {t(/* i18n-dynamic */ `contracts.templateEditor.sourceType.${v.sourceType}`)}
                  </div>
                  {v.status === 'draft' && canEdit && (
                    <button
                      type="button"
                      onClick={() => setPublishAskedFor(v.id)}
                      // Block publishing while the body buffer has un-saved edits:
                      // publishing an existing draft would ship the OLD stored
                      // content and the reload would wipe the typed buffer.
                      disabled={busy || dirty || stale}
                      title={stale ? t('contracts.templateEditor.stale') : dirty ? t('contracts.templateEditor.publishDirtyHint') : undefined}
                      aria-describedby={stale ? 'agreement-template-stale' : undefined}
                      data-testid="template-version-publish"
                      className="mt-1 w-full rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
                    >
                      {t('contracts.templateEditor.publish')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </aside>

        {/* Body editor / preview */}
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase text-muted-foreground">
              {t('contracts.templateEditor.body')}
            </h3>
            {(canWrite || hasText) && (
              <button
                type="button"
                onClick={togglePreview}
                data-testid="template-preview-toggle"
                className="text-xs text-primary hover:underline"
              >
                {!previewing
                  ? t('contracts.templateEditor.preview')
                  : canWrite ? t('contracts.templateEditor.edit') : t('contracts.templateEditor.reading.showText')}
              </button>
            )}
          </div>
          {canEdit && !previewing && (
            <p className="text-xs text-muted-foreground" data-testid="template-body-source">{bodySource}</p>
          )}
          {!canWrite && !previewing && (
            <p className="text-xs text-muted-foreground" data-testid="template-reading-source">
              {bodyVersion && hasText
                ? t('contracts.templateEditor.reading.source', { number: bodyVersion.versionNumber })
                : t('contracts.templateEditor.reading.empty')}
              {bodyVersion && hasText && (
                <>
                  {' '}
                  <StatusPill
                    role={bodyVersion.status === 'published' ? 'success' : 'neutral'}
                    label={t(/* i18n-dynamic */ `contracts.templateEditor.versionStatus.${bodyVersion.status}`)}
                  />
                </>
              )}
            </p>
          )}
          {previewing && (
            <p className="text-xs text-muted-foreground" data-testid="template-preview-examples">{t('contracts.templateEditor.previewExamples')}</p>
          )}
          {previewing ? (
            <AgreementText html={previewHtml} testId="template-preview" />
          ) : !canWrite ? (
            hasText && <AgreementText html={body} testId="template-body-text" />
          ) : (
            <RichTextEditor
              value={body}
              onChange={editBody}
              ariaLabel={t('contracts.templateEditor.bodyAria')}
              testId="template-body-editor"
            />
          )}
          {canEdit && !previewing && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => void saveDraft()}
                disabled={busy}
                data-testid="template-save-draft-btn"
                className="rounded-md bg-primary px-4 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
              >
                {busy ? t('contracts.templateEditor.saving') : t('contracts.templateEditor.saveDraft')}
              </button>
            </div>
          )}
        </section>

        {/* Variable panel */}
        <aside className="space-y-3" data-testid="template-variables">
          <div>
            <h3 className="text-xs font-semibold uppercase text-muted-foreground">
              {t('contracts.templateEditor.autoVariables')}
            </h3>
            <div className="mt-1 flex flex-wrap gap-1">
              {AUTO_CONTRACT_VARIABLES.map((name) => (!canWrite ? (
                <span key={name} className="rounded-full border bg-muted/40 px-2 py-0.5 font-mono text-[11px]">{name}</span>
              ) : (
                <button
                  key={name}
                  type="button"
                  disabled={archived || previewing}
                  onClick={() => insertVariable(name)}
                  data-testid="template-variable-chip"
                  className="rounded-full border bg-muted/40 px-2 py-0.5 font-mono text-[11px] hover:bg-muted disabled:opacity-50"
                >
                  {name}
                </button>
              )))}
            </div>
          </div>
          <div>
            <h3 className="text-xs font-semibold uppercase text-muted-foreground">
              {t('contracts.templateEditor.manualVariables')}
            </h3>
            {manualVariables.length === 0 ? (
              <p className="mt-1 text-xs text-muted-foreground">
                {t('contracts.templateEditor.noManualVariables')}
              </p>
            ) : (
              <ul className="mt-1 space-y-1" data-testid="template-manual-variables">
                {manualVariables.map((v) => (
                  <li key={v.name} className="font-mono text-[11px] text-foreground">
                    {v.name}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>
      </div>

      <ConfirmDialog
        open={newVersionConfirmOpen}
        onClose={() => setNewVersionConfirmOpen(false)}
        onConfirm={confirmNewVersion}
        variant="warning"
        title={t('contracts.templateEditor.newVersionConfirm.title')}
        message={t('contracts.templateEditor.newVersionConfirm.message')}
        confirmLabel={t('contracts.templateEditor.newVersionConfirm.confirm')}
        confirmTestId="template-new-version-confirm"
        dialogTestId="template-new-version-question"
      >
        {losesText && <p className="text-sm text-destructive">{t('contracts.templateEditor.newVersionConfirm.unsaved')}</p>}
      </ConfirmDialog>

      <ConfirmDialog
        open={versionToPublish !== undefined}
        onClose={() => setPublishAskedFor(null)}
        onConfirm={() => { setPublishAskedFor(null); if (versionToPublish) void publish(versionToPublish.id); }}
        variant="warning"
        title={t('agreements.templateEditor.publishConfirm.title')}
        message={publishMessage()}
        confirmLabel={t('contracts.templateEditor.publish')}
        confirmTestId="template-publish-confirm"
        dialogTestId="template-publish-question"
      />

      {openVersionId !== null && (
        <TemplateVersionDialog
          templateId={templateId}
          templateName={detail.name}
          version={detail.versions.find((v) => v.id === openVersionId)}
          edited={canWrite ? openVersionId === bodyVersion?.id && !startedEmpty : undefined}
          onClose={closeVersion}
        />
      )}

      <TemplateDetailsDialog
        open={detailsOpen}
        name={detail.name}
        description={detail.description}
        saving={busy}
        onClose={() => setDetailsOpen(false)}
        onSave={(details) => void saveDetails(details)}
      />

      <ArchiveTemplateDialog
        template={archiveConfirmOpen ? { id: templateId, name: detail.name } : null}
        onClose={() => setArchiveConfirmOpen(false)}
        onConfirm={() => void confirmArchive()}
      >
        {losesText && <p className="text-sm text-destructive" data-testid="agreement-template-archive-unsaved">{t('contracts.templateEditor.archiveUnsaved')}</p>}
      </ArchiveTemplateDialog>
    </div>
  );
}
