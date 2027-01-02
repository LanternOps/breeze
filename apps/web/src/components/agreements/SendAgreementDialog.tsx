import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, ActionError } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from '../shared/Dialog';
import MissingFieldsHint from '../shared/MissingFieldsHint';
import { fetchAllOrganizationsFrom } from '../../lib/fetchAllOrganizations';
import { listAllContracts } from '../../lib/listAllContracts';
import { reportActionError } from '../../lib/reportActionError';
import { isUnknownOutcome, requireApiAnswer } from '../../lib/unknownOutcome';
import {
  getContractTemplate,
  listContractTemplates,
  type ContractTemplateDetail,
  type ContractTemplateWithLatest,
  type TemplateVersionSummary,
} from '../../lib/api/contractTemplates';
import { getContract, type ContractSummary, type ContractDetail } from '../../lib/api/contracts';
import { AGREEMENT_REQUEST_DEFAULT_EXPIRY_DAYS, type AgreementRequestDefaultsDto } from '@breeze/shared';
import {
  getAgreementRequestDefaults,
  createAgreementRequest,
  updateAgreementRequest,
  deleteAgreementRequest,
  previewAgreementRequest,
  sendAgreementRequest,
  getAgreementRequest,
  AGREEMENT_EMAIL_REASONS,
  type AgreementEmailReason,
  type AgreementRequestPreview,
  type AgreementRequestBucket,
  type AgreementRequestRow,
  type SendAgreementRequestResult,
} from '../../lib/api/agreementRequests';
import SendAgreementPreview from './SendAgreementPreview';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });
const MAX_RECIPIENTS = 50;
/** What the server falls back to when the partner has no setting. The dialog
 *  never pre-fills it: the date stays blank until the partner's own default
 *  (GET …/defaults, #9075 W4a) is known, so it never jumps from +30 to the
 *  partner's value (#10294). A blank date is sent as "use the default". */
const BUILT_IN_EXPIRY_DAYS = AGREEMENT_REQUEST_DEFAULT_EXPIRY_DAYS;
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

const pad = (n: number) => String(n).padStart(2, '0');
const localDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localToday = () => localDay(new Date());
function defaultExpiry(days: number = BUILT_IN_EXPIRY_DAYS): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return localDay(d);
}
/** The picked calendar day, as the END of that day in the user's timezone. */
function endOfLocalDayIso(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y!, m! - 1, d!, 23, 59, 59, 999).toISOString();
}

/** Comma / semicolon / newline separated emails -> de-duplicated list. */
export function parseRecipients(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of text.split(/[,;\n]+/)) {
    const email = part.trim();
    if (!email || seen.has(email.toLowerCase())) continue;
    seen.add(email.toLowerCase());
    out.push(email);
  }
  return out;
}

interface Organization { id: string; name: string }

interface Props {
  open: boolean;
  onClose: () => void;
  /** Org-record embed / contract workspace: the organization is fixed. */
  lockedOrgId?: string;
  /** Contract embed / contract workspace: the contract is fixed. */
  lockedContractId?: string;
  /** Sent, or no answer came to creating or discarding: the page closes
   *  the dialog and reads its list of requests, which shows what is true. `view`:
   *  the list that holds the request, when that is known; else the waiting ones. */
  onSent: (view?: AgreementRequestBucket) => void;
}

const inputCls =
  'h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60';
const areaCls =
  'w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60';

/** Sends a standalone agreement for signature: create a draft, preview it with
 *  the variables resolved, then send. Closing after the draft exists deletes
 *  it, so cancelling never leaves an orphan draft behind. */
export default function SendAgreementDialog({ open, onClose, lockedOrgId, lockedContractId, onSent }: Props) {
  const { t } = useTranslation('billing');
  const [orgs, setOrgs] = useState<Organization[]>([]);
  const [orgsFailed, setOrgsFailed] = useState(false);
  const [contractFailed, setContractFailed] = useState(false);
  const [contractsFailed, setContractsFailed] = useState(false);
  const [contractsLoading, setContractsLoading] = useState(false);
  const [pickedOrgId, setPickedOrgId] = useState('');
  const [contractOrgId, setContractOrgId] = useState('');
  const [lockedContractName, setLockedContractName] = useState('');
  const [templates, setTemplates] = useState<ContractTemplateWithLatest[]>([]);
  const [templatesFailed, setTemplatesFailed] = useState(false);
  /** Of templates whose newest version is a draft: the published one before it. Null: there is none. */
  const [publishedBefore, setPublishedBefore] = useState<Record<string, TemplateVersionSummary | null>>({});
  const [versionsFailed, setVersionsFailed] = useState(false);
  const [contracts, setContracts] = useState<ContractSummary[]>([]);
  const [templateId, setTemplateId] = useState('');
  const [contractId, setContractId] = useState('');
  const [recipientsText, setRecipientsText] = useState('');
  const [cover, setCover] = useState('');
  const [expiry, setExpiry] = useState('');
  const [label, setLabel] = useState('');
  const [touched, setTouched] = useState(false);
  // What the last press was refused for, read out once: a change to the field empties it.
  const [refused, setRefused] = useState<{ recipients?: string; expiry?: string }>({});
  const recipientsRef = useRef<HTMLTextAreaElement>(null);
  const expiryRef = useRef<HTMLInputElement>(null);

  const [draftId, setDraftId] = useState<string | null>(null);
  const [preview, setPreview] = useState<AgreementRequestPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  /** Why the preview could not be shown (server message when it gave one). */
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  /** After a send without an answer: what the server said about this request when
   *  it was read again. The draft id stays, so that another press of Send can only
   *  concern the same request, which the server sends once. */
  const [sendCheck, setSendCheck] = useState<'draft' | 'unknown' | null>(null);

  // The address last auto-filled from the org's billing contact, so a later org
  // change can replace it without ever clobbering something the tech typed.
  const prefilled = useRef('');
  // #9075 W4a: the partner's resolved agreement defaults for this org, and the
  // expiry day last auto-filled from them (same no-clobber rule as recipients).
  const [defaults, setDefaults] = useState<AgreementRequestDefaultsDto | null>(null);
  const [defaultsFailed, setDefaultsFailed] = useState(false);
  // The value the dialog itself filled in ('' until the partner default is
  // known); a date the tech typed differs from it and is never overwritten.
  const prefilledExpiry = useRef('');

  const orgId = lockedOrgId ?? (contractOrgId || pickedOrgId);
  const orgLocked = Boolean(lockedOrgId || lockedContractId);

  useEffect(() => {
    if (!open) return;
    setPickedOrgId(''); setContractOrgId(''); setTemplateId(''); setContractId(lockedContractId ?? '');
    prefilledExpiry.current = '';
    setDefaults(null);
    setRecipientsText(''); setCover(''); setExpiry(''); setLabel(''); setTouched(false); setRefused({});
    setDraftId(null); setPreview(null); setPreviewLoading(false); setPreviewError(null); setValues({});
    setLockedContractName(''); setOrgsFailed(false); setContractFailed(false); setContractsFailed(false);
    setBusy(false); setSendCheck(null); setPublishedBefore({});
    prefilled.current = '';
  }, [open, lockedContractId]);

  useEffect(() => {
    if (!open) return;
    void (async () => {
      try {
        setOrgs(await fetchAllOrganizationsFrom<Organization>('/orgs/organizations'));
        setOrgsFailed(false);
      } catch (err) {
        if ((err as { status?: number }).status === 401) return UNAUTHORIZED();
        setOrgsFailed(true);
      }
    })();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await listContractTemplates();
        if (res.status === 401) return UNAUTHORIZED();
        const body = (await res.json().catch(() => null)) as { data?: ContractTemplateWithLatest[] } | null;
        if (cancelled) return;
        if (!res.ok || !body) { setTemplatesFailed(true); return; }
        setTemplatesFailed(false);
        setTemplates(body.data ?? []);
      } catch {
        if (!cancelled) setTemplatesFailed(true);
      }
    })();
    return () => { cancelled = true; };
  }, [open]);

  // Locked contract: resolve its display name and (contract-only embed) its org.
  useEffect(() => {
    if (!open || !lockedContractId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await getContract(lockedContractId);
        if (res.status === 401) return UNAUTHORIZED();
        const body = (await res.json().catch(() => null)) as { data?: ContractDetail } | null;
        if (cancelled) return;
        if (!res.ok || !body?.data) { setContractFailed(true); return; }
        setContractFailed(false);
        setContractOrgId(body.data.contract.orgId);
        setLockedContractName(body.data.contract.name);
      } catch {
        if (!cancelled) setContractFailed(true);
      }
    })();
    return () => { cancelled = true; };
  }, [open, lockedContractId]);

  useEffect(() => {
    // Those of the organization before must not be offered while the new ones are read.
    setContracts([]);
    setContractsFailed(false);
    const reading = Boolean(open && orgId && !lockedContractId);
    setContractsLoading(reading);
    if (!reading) return;
    let cancelled = false;
    void (async () => {
      try {
        const list = await listAllContracts(orgId);
        if (cancelled) return;
        setContracts(list);
      } catch (err) {
        if ((err as { status?: number }).status === 401) return UNAUTHORIZED();
        if (!cancelled) setContractsFailed(true);
      } finally {
        if (!cancelled) setContractsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [open, orgId, lockedContractId]);

  // Recipients default to the org's billing contact (same lookup as the quote
  // composer). Functional updates + the `prefilled` ref mean a slow response or
  // an org switch never overwrites an address the tech typed.
  useEffect(() => {
    // The contact of the organization before goes at once: this agreement is not theirs.
    const former = prefilled.current;
    prefilled.current = '';
    setRecipientsText((cur) => (cur === former ? '' : cur));
    if (!open || !orgId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetchWithAuth(`/orgs/organizations/${orgId}`);
        if (res.status === 401) return UNAUTHORIZED();
        if (!res.ok) return;
        const org = (await res.json()) as { billingContact?: { email?: string | null } | null };
        const email = org.billingContact?.email?.trim();
        if (cancelled) return;
        prefilled.current = email ?? '';
        setRecipientsText((cur) => (cur === '' ? email ?? '' : cur));
      } catch (err) {
        // Leave Recipients empty; the tech types them.
        console.warn('[SendAgreementDialog] billing-contact prefill failed', err);
      }
    })();
    return () => { cancelled = true; };
  }, [open, orgId]);

  // Expiry defaults to the partner's setting (Billing settings → Agreements),
  // resolved server-side for the org's owning partner. A read failure leaves the
  // date blank: the server resolves the same default at create (#10294).
  useEffect(() => {
    // A previous org (possibly another partner's) must not keep its hint.
    setDefaults(null);
    setDefaultsFailed(false);
    if (!open || !orgId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await getAgreementRequestDefaults(orgId);
        if (res.status === 401) return UNAUTHORIZED();
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { data?: AgreementRequestDefaultsDto } | null;
        if (!body?.data) throw new Error('response carried no defaults');
        if (cancelled) return;
        const next = defaultExpiry(body.data.defaultExpiryDays);
        const previous = prefilledExpiry.current;
        prefilledExpiry.current = next;
        setDefaults(body.data);
        setExpiry((cur) => (cur === previous ? next : cur));
      } catch (err) {
        if (cancelled) return;
        // Say so next to the date: the sender must know their default was not
        // loaded, and that a blank date still gets it (frozen at create).
        setDefaultsFailed(true);
        console.warn('[SendAgreementDialog] agreement defaults read failed; leaving the expiry blank for the server default', err);
      }
    })();
    return () => { cancelled = true; };
  }, [open, orgId]);

  const inReach = useMemo(
    () => (orgId ? templates.filter((tpl) => tpl.status === 'active' && (tpl.ownerScope === 'partner' || tpl.orgId === orgId)) : []),
    [templates, orgId],
  );
  // The list names only the newest version. The server sends the newest published one,
  // which a template still has after someone started a further draft.
  useEffect(() => {
    setVersionsFailed(false);
    if (!open) return;
    let cancelled = false;
    for (const tpl of inReach) {
      const newest = tpl.latestVersion;
      if (!newest || newest.status === 'published' || newest.versionNumber <= 1) continue;
      void (async () => {
        try {
          const res = await getContractTemplate(tpl.id);
          if (cancelled) return;
          if (res.status === 401) return UNAUTHORIZED();
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const { versions } = ((await res.json()) as { data: ContractTemplateDetail }).data;
          const published = versions.find((v) => v.status === 'published') ?? null;
          if (!cancelled) setPublishedBefore((prev) => ({ ...prev, [tpl.id]: published }));
        } catch (err) {
          if (cancelled) return;
          console.warn('[SendAgreementDialog] reading the versions of a template failed', err);
          setVersionsFailed(true);
        }
      })();
    }
    return () => { cancelled = true; };
  }, [open, inReach]);

  const { usable, unpublished } = useMemo(() => {
    const offered: { id: string; name: string; versionNumber: number }[] = [];
    let without = 0;
    for (const tpl of inReach) {
      const newest = tpl.latestVersion;
      const published = newest?.status === 'published' ? newest : publishedBefore[tpl.id];
      if (published) offered.push({ id: tpl.id, name: tpl.name, versionNumber: published.versionNumber });
      // Undefined: a later draft whose older versions are not read (yet).
      else if (published === null || !newest || newest.versionNumber <= 1) without += 1;
    }
    return { usable: offered, unpublished: without };
  }, [inReach, publishedBefore]);
  useEffect(() => {
    if (templateId && !usable.some((tpl) => tpl.id === templateId)) setTemplateId('');
  }, [templateId, usable]);

  const recipients = useMemo(() => parseRecipients(recipientsText), [recipientsText]);
  const invalidEmails = recipients.filter((e) => !EMAIL_RE.test(e));
  const recipientsError = recipients.length === 0
    ? t('agreements.send.recipientsRequired')
    : recipients.length > MAX_RECIPIENTS
      ? t('agreements.send.recipientsTooMany')
      : invalidEmails.length > 0
        ? t('agreements.send.recipientsInvalid', { emails: invalidEmails.join(', ') })
        : null;
  const expiryOk = expiry === '' || expiry >= localToday();
  const ready = Boolean(orgId && templateId && !recipientsError && expiryOk);
  const orgName = orgs.find((o) => o.id === orgId)?.name ?? '';

  /** Failure handler shared by every mutation. True: no answer came, so the
   *  result is not known. */
  const fail = useCallback((err: unknown, fallback: string) => {
    return reportActionError(err, fallback);
  }, []);

  const loadPreview = useCallback(async (id: string) => {
    setPreviewLoading(true);
    try {
      const res = await previewAgreementRequest(id);
      if (res.status === 401) return UNAUTHORIZED();
      const body = (await res.json().catch(() => null)) as { data?: AgreementRequestPreview; error?: string } | null;
      if (!res.ok || !body?.data) {
        // A refusal the sender can act on (e.g. 422 SELLER_UNAVAILABLE for an
        // organization-scope account) carries its own message — show it.
        setPreviewError((!res.ok && body?.error) || t('agreements.send.preview.error'));
        return;
      }
      setPreviewError(null);
      setPreview(body.data);
    } catch (err) {
      console.error('[SendAgreementDialog] preview failed', err);
      setPreviewError(t('agreements.send.preview.error'));
    } finally {
      setPreviewLoading(false);
    }
  }, [t]);

  const createDraft = async () => {
    if (busy) return;
    setTouched(true);
    setRefused({ recipients: recipientsError ?? undefined, expiry: expiryOk ? undefined : t('agreements.send.expiryPast') });
    if (recipientsError) recipientsRef.current?.focus();
    else if (!expiryOk) expiryRef.current?.focus();
    if (!ready) return;
    setBusy(true);
    try {
      const id = await runAction({
        request: () => createAgreementRequest({
          orgId,
          templateId,
          contractId: lockedContractId ?? (contractId || undefined),
          recipients,
          coverMessage: cover.trim() || undefined,
          expiresAt: expiry ? endOfLocalDayIso(expiry) : undefined,
          label: label.trim() || undefined,
        }),
        errorFallback: t('agreements.send.createError'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: (data) => (requireApiAnswer(data) as { data: { id: string } }).data.id,
        onUnauthorized: UNAUTHORIZED,
      });
      setDraftId(id);
      await loadPreview(id);
    } catch (err) {
      // A draft may exist now; a second press here would make another one.
      if (fail(err, t('agreements.send.createError'))) onSent();
    } finally {
      setBusy(false);
    }
  };

  const updatePreview = async () => {
    if (!draftId || busy) return;
    setBusy(true);
    try {
      const filled = Object.fromEntries(
        Object.entries(values).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v !== ''),
      );
      await runAction({
        request: () => updateAgreementRequest(draftId, { variableValues: filled }),
        errorFallback: t('agreements.send.updateError'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      await loadPreview(draftId);
    } catch (err) {
      if (fail(err, t('agreements.send.updateError'))) await loadPreview(draftId);
    } finally {
      setBusy(false);
    }
  };

  /** Reads this one request after a send whose result is not known. */
  const checkSent = async (id: string) => {
    let request: Pick<AgreementRequestRow, 'status'> | undefined;
    try {
      const res = await getAgreementRequest(id);
      if (res.status === 401) return UNAUTHORIZED();
      if (res.ok) request = ((await res.json().catch(() => null)) as { data?: AgreementRequestRow } | null)?.data;
    } catch (err) {
      console.error('[SendAgreementDialog] reading the request again failed', err);
    }
    if (!request?.status) { setSendCheck('unknown'); return; }
    if (request.status === 'draft') { setSendCheck('draft'); return; }
    setDraftId(null);
    showToast({ type: 'warning', message: t('agreements.send.check.sent') });
    onSent(request.status === 'signed' ? 'signed' : ['sent', 'viewed'].includes(request.status) ? 'pending' : 'closed');
  };

  const checkAgain = async () => {
    if (!draftId || busy) return;
    setBusy(true);
    try {
      await checkSent(draftId);
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    if (!draftId || busy || !preview || preview.unresolved.length > 0) return;
    setBusy(true);
    try {
      const result = await runAction<SendAgreementRequestResult>({
        request: () => sendAgreementRequest(draftId),
        errorFallback: t('agreements.send.sendError'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: (data) => (requireApiAnswer(data) as { data: SendAgreementRequestResult }).data,
        onUnauthorized: UNAUTHORIZED,
      });
      setDraftId(null); // sent: nothing left to discard on close
      if (result.emailed) {
        showToast({ type: 'success', message: t('agreements.send.sent', { count: result.recipients.length }) });
      } else {
        // The API's enum can grow ahead of this bundle; never build a missing key.
        const reason: AgreementEmailReason =
          result.emailReason && AGREEMENT_EMAIL_REASONS.includes(result.emailReason) ? result.emailReason : 'send_failed';
        showToast({
          type: 'warning',
          // i18n-dynamic: key built from the API's emailReason enum.
          message: t(/* i18n-dynamic */ `agreements.send.notEmailed.${reason}`),
        });
      }
      onSent();
    } catch (err) {
      // It may have been sent: keep the draft and ask the server what became of it.
      // The same when it refuses a second press: the first one may have worked.
      const unknown = fail(err, t('agreements.send.sendError'));
      if (unknown || (sendCheck && err instanceof ActionError && err.status !== 401)) await checkSent(draftId);
    } finally {
      setBusy(false);
    }
  };

  /** Close; a draft that was created but never sent is deleted first. */
  const close = async () => {
    if (busy) return;
    // It may have been sent, so it is not deleted; the list shows what it is.
    if (sendCheck === 'unknown') { setDraftId(null); onSent(); return; }
    if (draftId) {
      setBusy(true);
      try {
        await runAction({
          request: () => deleteAgreementRequest(draftId),
          errorFallback: t('agreements.send.discardError'),
          onUnauthorized: UNAUTHORIZED,
          // 404: the draft is already gone, which is what closing wanted.
          suppressErrorToast: (status, code, body) => status === 404 || isUnknownOutcome(status, code, body),
          parseSuccess: requireApiAnswer,
        });
      } catch (err) {
        // 404 = already deleted elsewhere; closing wanted exactly that.
        // After an unanswered send a refusal may mean that it went out after all: show the list.
        if (!(err instanceof ActionError && err.status === 404) && (fail(err, t('agreements.send.discardError')) || sendCheck)) {
          setDraftId(null);
          onSent();
          return;
        }
      } finally {
        setBusy(false);
      }
      setDraftId(null);
    }
    onClose();
  };

  const step2 = draftId !== null;
  const missing = step2
    ? preview?.unresolved ?? []
    : [
        ...(orgId ? [] : [t('agreements.recordSigned.organization')]),
        ...(templateId ? [] : [t('agreements.recordSigned.template')]),
      ];
  const missingId = missing.length > 0 ? 'agreements-send-missing' : undefined;
  const selectedTemplate = usable.find((tpl) => tpl.id === templateId);

  const { requestClose, discardDialog } = useDiscardGuard({
    // What Breeze filled in is not counted. While it is not known whether it was sent,
    // closing deletes nothing: it goes to the list.
    dirty: open && sendCheck !== 'unknown' && (
      step2 || pickedOrgId !== '' || templateId !== '' || (!lockedContractId && contractId !== '')
      || cover !== '' || label !== ''
      || (recipientsText !== '' && recipientsText !== prefilled.current)
      || (expiry !== '' && expiry !== prefilledExpiry.current)
    ),
    busy,
    onClose: () => void close(),
  });

  return (
    <>
      <Dialog
        open={open}
        onClose={requestClose}
        title={t('agreements.send.title')}
        labelledBy="agreements-send-title"
        maxWidth="lg"
        alignTop
        className="p-6"
      >
        <div data-testid="agreements-send-dialog">
          <h3 id="agreements-send-title" className="text-base font-semibold text-foreground">
            {t('agreements.send.title')}
          </h3>

          {!step2 ? (
            <div className="mt-4 space-y-3">
              <label className="block">
                <span className="mb-1 block text-sm font-medium text-foreground">{t('agreements.recordSigned.organization')}</span>
                <select
                  value={orgId}
                  onChange={(e) => { setPickedOrgId(e.target.value); setTemplateId(''); setContractId(''); }}
                  disabled={busy || orgLocked}
                  data-testid="agreements-send-org"
                  className={inputCls}
                >
                  {!orgId && <option value="">{t('agreements.recordSigned.organizationPlaceholder')}</option>}
                  {orgId && !orgs.some((o) => o.id === orgId) && <option value={orgId}>{orgName || orgId}</option>}
                  {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                </select>
                {orgsFailed && !orgLocked && (
                  <span className="mt-1 block text-xs text-destructive">{t('agreements.recordSigned.orgsError')}</span>
                )}
                {contractFailed && (
                  <span className="mt-1 block text-xs text-destructive">{t('agreements.recordSigned.contractError')}</span>
                )}
              </label>

              <div>
                <label htmlFor="agreements-send-template" className="mb-1 block text-sm font-medium text-foreground">{t('agreements.recordSigned.template')}</label>
                <select
                  id="agreements-send-template"
                  value={templateId}
                  onChange={(e) => setTemplateId(e.target.value)}
                  disabled={busy || !orgId}
                  aria-describedby="agreements-send-template-hints"
                  data-testid="agreements-send-template"
                  className={inputCls}
                >
                  <option value="">{t('agreements.recordSigned.templatePlaceholder')}</option>
                  {usable.map((tpl) => (
                    <option key={tpl.id} value={tpl.id}>
                      {t('contracts.contractDetail.documents.templateVersion', { name: tpl.name, number: tpl.versionNumber })}
                    </option>
                  ))}
                </select>
                <div id="agreements-send-template-hints">
                  {(templatesFailed || versionsFailed) && (
                    <span className="mt-1 block text-xs text-destructive" data-testid="agreements-send-templates-error">
                      {t('agreements.recordSigned.templatesError')}
                    </span>
                  )}
                  {unpublished > 0 && (
                    <span className="mt-1 block text-xs text-muted-foreground" data-testid="agreements-send-templates-unpublished">
                      {t('agreements.send.templatesUnpublished', { count: unpublished })}
                    </span>
                  )}
                </div>
              </div>

              <label className="block">
                <span className="mb-1 block text-sm font-medium text-foreground">{t('agreements.send.contract')}</span>
                <select
                  value={lockedContractId ?? contractId}
                  onChange={(e) => setContractId(e.target.value)}
                  disabled={busy || contractsLoading || Boolean(lockedContractId)}
                  data-testid="agreements-send-contract"
                  className={inputCls}
                >
                  <option value="">{contractsLoading ? t('common:states.loading') : t('agreements.recordSigned.contractNone')}</option>
                  {lockedContractId && <option value={lockedContractId}>{lockedContractName || lockedContractId}</option>}
                  {contracts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                {contractsFailed && (
                  <span className="mt-1 block text-xs text-destructive">{t('agreements.send.contractsError')}</span>
                )}
              </label>

              <div>
                <label htmlFor="agreements-send-recipients" className="mb-1 block text-sm font-medium text-foreground">{t('agreements.send.recipients')}</label>
                <textarea
                  id="agreements-send-recipients"
                  ref={recipientsRef}
                  value={recipientsText}
                  rows={2}
                  onChange={(e) => { setRecipientsText(e.target.value); setRefused((r) => ({ ...r, recipients: undefined })); }}
                  disabled={busy}
                  aria-invalid={touched && recipientsError ? true : undefined}
                  aria-describedby={`${touched && recipientsError ? 'agreements-send-recipients-error ' : ''}agreements-send-recipients-help`}
                  data-testid="agreements-send-recipients"
                  className={areaCls}
                />
                <span id="agreements-send-recipients-help" className="mt-1 block text-xs text-muted-foreground">
                  {t('agreements.send.recipientsHelp')}
                </span>
                {touched && recipientsError && (
                  <span id="agreements-send-recipients-error" className="mt-1 block text-xs text-destructive" data-testid="agreements-send-recipients-error">
                    {recipientsError}
                  </span>
                )}
                <span role="alert" className="sr-only" data-testid="agreements-send-recipients-alert">{recipientsError && refused.recipients}</span>
              </div>

              <label className="block">
                <span className="mb-1 block text-sm font-medium text-foreground">{t('agreements.send.cover')}</span>
                <textarea
                  value={cover}
                  rows={3}
                  maxLength={2000}
                  onChange={(e) => setCover(e.target.value)}
                  disabled={busy}
                  data-testid="agreements-send-cover"
                  className={areaCls}
                />
              </label>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="agreements-send-expiry" className="mb-1 block text-sm font-medium text-foreground">{t('agreements.send.expiry')}</label>
                  <input
                    id="agreements-send-expiry"
                    ref={expiryRef}
                    type="date"
                    value={expiry}
                    min={localToday()}
                    onChange={(e) => { setExpiry(e.target.value); setRefused((r) => ({ ...r, expiry: undefined })); }}
                    disabled={busy}
                    aria-invalid={touched && !expiryOk ? true : undefined}
                    aria-describedby={`${touched && !expiryOk ? 'agreements-send-expiry-error ' : ''}agreements-send-expiry-hints`}
                    data-testid="agreements-send-expiry"
                    className={inputCls}
                  />
                  {touched && !expiryOk && (
                    <span id="agreements-send-expiry-error" className="mt-1 block text-xs text-destructive" data-testid="agreements-send-expiry-error">
                      {t('agreements.send.expiryPast')}
                    </span>
                  )}
                  <span role="alert" className="sr-only" data-testid="agreements-send-expiry-alert">{!expiryOk && refused.expiry}</span>
                  <div id="agreements-send-expiry-hints">
                  {defaults && (
                    <span className="mt-1 block text-xs text-muted-foreground" data-testid="agreements-send-expiry-default">
                      {t('agreements.send.expiryDefaultHint', { count: defaults.defaultExpiryDays })}
                    </span>
                  )}
                  {expiry === '' && !defaults && !defaultsFailed && (
                    <span className="mt-1 block text-xs text-muted-foreground" data-testid="agreements-send-expiry-blank">
                      {t('agreements.send.expiryBlankHint')}
                    </span>
                  )}
                  {defaultsFailed && (
                    <span className="mt-1 block text-xs text-muted-foreground" data-testid="agreements-send-expiry-default-unavailable">
                      {t('agreements.send.expiryDefaultUnavailable')}
                    </span>
                  )}
                  {defaults?.autoReminder && (
                    <span className="mt-1 block text-xs text-muted-foreground" data-testid="agreements-send-auto-reminder">
                      {t('agreements.send.autoReminderHint', {
                        count: defaults.autoReminder.intervalDays, max: defaults.autoReminder.maxReminders,
                      })}
                    </span>
                  )}
                  </div>
                </div>
                <label className="block">
                  <span className="mb-1 block text-sm font-medium text-foreground">{t('agreements.send.label')}</span>
                  <input
                    type="text"
                    value={label}
                    maxLength={200}
                    onChange={(e) => setLabel(e.target.value)}
                    disabled={busy}
                    data-testid="agreements-send-label"
                    aria-describedby="agreements-send-label-hint"
                    className={inputCls}
                  />
                  <span id="agreements-send-label-hint" className="mt-1 block text-xs text-muted-foreground" data-testid="agreements-send-label-hint">
                    {t('agreements.send.labelHint')}
                  </span>
                </label>
              </div>
            </div>
          ) : (
            <div className="mt-4 space-y-3">
              <p className="text-sm text-muted-foreground">
                {[
                  selectedTemplate
                    ? t('contracts.contractDetail.documents.templateVersion', {
                        name: selectedTemplate.name, number: selectedTemplate.versionNumber,
                      })
                    : null,
                  orgName || null,
                  recipients.join(', '),
                ].filter(Boolean).join(' · ')}
              </p>
              <SendAgreementPreview
                preview={preview}
                loading={previewLoading}
                error={previewError}
                values={values}
                onValueChange={(name, value) => setValues((prev) => ({ ...prev, [name]: value }))}
                onUpdate={() => void updatePreview()}
                busy={busy}
              />
            </div>
          )}

          {sendCheck && (
            <div
              role="status"
              className="mt-4 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
              data-testid={sendCheck === 'draft' ? 'agreements-send-still-draft' : 'agreements-send-unknown'}
            >
              <p>{sendCheck === 'draft' ? t('agreements.send.check.stillDraft') : t('agreements.send.check.unknown')}</p>
              {sendCheck === 'unknown' && (
                <button
                  type="button"
                  onClick={() => void checkAgain()}
                  aria-disabled={busy || undefined}
                  data-testid="agreements-send-check"
                  className="mt-2 rounded-md border bg-background px-3 py-1 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                >
                  {t('agreements.send.check.again')}
                </button>
              )}
            </div>
          )}

          <div className="mt-4">
            <MissingFieldsHint id="agreements-send-missing" fields={missing} testId="agreements-send-missing" />
          </div>

          <div className="mt-4 flex justify-end gap-3">
            <button
              type="button"
              onClick={requestClose}
              disabled={busy}
              data-testid="agreements-send-cancel"
              className="rounded-md border px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
            >
              {t('common:actions.cancel')}
            </button>
            {!step2 ? (
              // Two keys: with one element for both, a second Enter on Create would press Send.
              <button
                key="create"
                type="button"
                onClick={() => void createDraft()}
                disabled={!orgId || !templateId}
                aria-disabled={busy || undefined}
                aria-describedby={missingId}
                data-testid="agreements-send-create"
                className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                {busy ? t('agreements.send.creating') : t('agreements.send.createDraft')}
              </button>
            ) : (
              <button
                key="send"
                type="button"
                onClick={() => void send()}
                disabled={!preview || preview.unresolved.length > 0}
                aria-disabled={busy || undefined}
                aria-describedby={missingId}
                data-testid="agreements-send-submit"
                className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                {busy ? t('agreements.send.sending') : t('agreements.send.submit')}
              </button>
            )}
          </div>
        </div>
      </Dialog>
      {discardDialog}
    </>
  );
}
