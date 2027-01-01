import { useEffect, useMemo, useState } from 'react';
import { Download } from 'lucide-react';
import { DocumentAgreementBody, DocumentHeader, DocumentPaper } from '@breeze/document-ui';
import type { AgreementBody, DocumentBranding, DocumentHeaderModel, SanitizedHtml } from '@breeze/shared/documents';
import { portalApi, publicAgreementFilePath, publicApiPath, type PublicAgreementDetail } from '@/lib/api';
import { cn } from '@/lib/utils';
import { portalAgreementHostComponents } from './documentHostComponents';
import { SignaturePanel } from './SignaturePanel';
import { StatePanel } from './autopay/StatePanel';
import { BTN_SECONDARY } from './ui';

type Status = PublicAgreementDetail['request']['status'];

interface PublicAgreementViewProps {
  token: string;
  /** Test seam only: the page never passes this (it fetches client-side so the signer's IP keys the rate bucket). */
  initial?: PublicAgreementDetail | null;
}

type Gone = { code: string | undefined; partnerName: string | null };

/** The card every "no agreement to show" state sits on (the sheet of AutopayShell). */
const PANEL = 'mx-auto w-full max-w-xl rounded-xl border border-border bg-card p-5 sm:p-8';

function dateOf(value: string): { text: string; iso: string } {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const d = new Date(dateOnly ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(d.getTime())) return { text: value, iso: value };
  return {
    text: d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric', ...(dateOnly ? { timeZone: 'UTC' } : {}) }),
    iso: dateOnly ? value : d.toISOString(),
  };
}

function statusChip(status: Status): NonNullable<DocumentHeaderModel['status']> {
  switch (status) {
    case 'signed': return { label: 'Signed', tone: 'success' };
    case 'declined': return { label: 'Declined', tone: 'danger' };
    default: return { label: 'Awaiting signature', tone: 'info' };
  }
}

/** A request the API refuses by name (410): the title and who to ask. */
function goneCopy(gone: Gone): { title: string; next: string } {
  const sender = gone.partnerName ?? 'the company that sent it';
  if (gone.code === 'LINK_REVOKED') {
    return { title: 'This agreement request was withdrawn', next: `There is nothing for you to sign. If you expected to, please contact ${sender}.` };
  }
  if (gone.code === 'AGREEMENT_EXPIRED') {
    return { title: 'This agreement request has expired', next: `It can't be signed any more. Ask ${sender} to send you a new one.` };
  }
  return { title: 'This link is no longer available', next: `Ask ${sender} if you still need to sign this agreement.` };
}

export function PublicAgreementView({ token, initial = null }: PublicAgreementViewProps) {
  const [detail, setDetail] = useState<PublicAgreementDetail | null>(initial);
  const [loading, setLoading] = useState(initial == null);
  const [gone, setGone] = useState<Gone | null>(null);
  /** The load failed in a way that may pass (no answer, 429, 5xx): offer to try again. */
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<Status | ''>(initial?.request.status ?? '');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [signedEmail, setSignedEmail] = useState<string | null>(null);
  /** True only when the decline happened on this page load (vs. reopening an answered link). */
  const [declinedHere, setDeclinedHere] = useState(false);

  useEffect(() => {
    if (initial) return;
    let cancelled = false;
    void portalApi.getPublicAgreement(token, { redirectOnUnauthorized: false }).then((res) => {
      if (cancelled) return;
      if (res.data?.data) {
        setDetail(res.data.data);
        setStatus(res.data.data.request.status);
      } else if (res.statusCode === 410) {
        const branding = (res.errorData as { branding?: { partnerName?: string } } | undefined)?.branding;
        setGone({ code: res.code, partnerName: branding?.partnerName ?? null });
      } else if (res.statusCode !== 400 && res.statusCode !== 401) {
        setLoadFailed(true);
      } // else: a link the API doesn't know or no longer honours; it answers both the same.
      setLoading(false);
    }).catch((err: unknown) => {
      // portalApi normally resolves to { error }; never leave the page on
      // "Loading agreement…" if it ever rejects.
      if (cancelled) return;
      console.error('[PublicAgreementView] load failed', err);
      setLoadFailed(true);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [token, initial, attempt]);

  const tryAgain = () => { setLoadFailed(false); setLoading(true); setAttempt((n) => n + 1); };

  const view = useMemo(() => {
    if (!detail) return null;
    const { request, template, branding, parties } = detail;
    const live: Status = status || request.status;
    const signed = live === 'signed';
    const dates: DocumentHeaderModel['dates'] = [];
    if (request.effectiveDate) dates.push({ label: 'Effective', value: dateOf(request.effectiveDate) });
    if (signed && request.signedAt) dates.push({ label: 'Signed', value: dateOf(request.signedAt) });
    else if (!signed && live !== 'declined') dates.push({ label: 'Expires', value: dateOf(request.expiresAt) });
    const header: DocumentHeaderModel = {
      eyebrow: 'Agreement',
      number: template.name,
      subtitle: `Agreement from ${parties.partnerName}${parties.orgName ? ` for ${parties.orgName}` : ''}`,
      status: statusChip(live),
      dates,
      billTo: null,
    };
    const docBranding: DocumentBranding = {
      logo: branding.logoUrl ? { kind: 'url', url: branding.logoUrl } : null,
      logoAlt: branding.partnerName,
      wordmark: branding.partnerName,
      theme: 'classic',
      pageSize: 'letter',
      seller: branding.seller,
    };
    const footer = `${template.name} · v${template.versionNumber}`;
    const unavailableText = 'This agreement is not available to view.';
    const body: AgreementBody = template.sourceType === 'uploaded'
      ? {
          kind: 'uploaded',
          file: detail.fileUrl ? { kind: 'agreement_file', id: request.id } : null,
          fileTitle: template.name,
          downloadLabel: 'Download agreement',
          footer,
          unavailableText,
        }
      : { kind: 'authored', html: (detail.html as SanitizedHtml | null), footer, unavailableText };
    return { header, docBranding, body, components: portalAgreementHostComponents(publicAgreementFilePath(token)) };
  }, [detail, status, token]);

  if (loading) {
    return (
      <div data-testid="public-agreement-loading" role="status" className="mx-auto max-w-lg p-8 text-center text-sm text-muted-foreground">
        Loading agreement…
      </div>
    );
  }

  if (gone) {
    const copy = goneCopy(gone);
    return (
      <div className={PANEL}>
        <StatePanel title={copy.title} testId="public-agreement-unavailable"><p>{copy.next}</p></StatePanel>
      </div>
    );
  }

  if (loadFailed) {
    return (
      <div className={PANEL}>
        <StatePanel title="We couldn't open this agreement" testId="public-agreement-error"
          primary={{ label: 'Try again', onClick: tryAgain, testId: 'public-agreement-retry' }}>
          <p>Something went wrong on our side or with the connection. Nothing about your agreement has changed.</p>
          <p>Try again in a moment. If it keeps happening, let the company that sent it know.</p>
        </StatePanel>
      </div>
    );
  }

  if (!detail || !view) {
    return (
      <div className={PANEL}>
        <StatePanel title="This agreement link doesn't work" testId="public-agreement-error">
          <p>It may have expired, or part of the address may be missing. Check that you opened the whole link from your email.</p>
          <p>If it still doesn&apos;t work, ask the company that sent it for a new one.</p>
        </StatePanel>
      </div>
    );
  }

  const { request, parties } = detail;
  const live: Status = status || request.status;
  const open = live === 'sent' || live === 'viewed';

  const accept = async (signerName: string, signerEmail?: string) => {
    if (busy || !signerName.trim() || !signerEmail) return;
    setBusy(true);
    setMsg(null);
    const res = await portalApi.acceptPublicAgreement(token, signerName.trim(), signerEmail);
    setBusy(false);
    if (res.error) {
      setMsg(res.error);
      return;
    }
    setSignedEmail(signerEmail);
    setStatus('signed');
  };

  const decline = async (reason?: string) => {
    if (busy) return;
    setBusy(true);
    setMsg(null);
    const res = await portalApi.declinePublicAgreement(token, reason);
    setBusy(false);
    if (res.error) {
      setMsg(res.error);
      return;
    }
    setDeclinedHere(true);
    setStatus('declined');
  };

  // Reopening an answered link (#10199): the API keeps the link viewable after
  // the answer (read-only), so say when it happened instead of "invalid".
  const signedOn = request.signedAt ? dateOf(request.signedAt) : null;
  const declinedOn = request.declinedAt ? dateOf(request.declinedAt) : null;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-5 p-2 sm:p-4">
      <DocumentPaper theme={view.docBranding.theme}>
        <DocumentHeader header={view.header} branding={view.docBranding} components={view.components} />
        <DocumentAgreementBody body={view.body} title={detail.template.name} components={view.components} />
        {open && (
          <div className="space-y-4">
            <SignaturePanel
              onAccept={(name, email) => void accept(name, email)}
              onDecline={(reason) => void decline(reason)}
              busy={busy}
              testIdPrefix="public-agreement"
              agreements={[]}
              acceptLabel="Sign agreement"
              heading="Sign this agreement"
              intro="By typing your full legal name and selecting Sign agreement, you electronically accept this agreement."
              requireSignerEmail
              documentNoun="agreement"
            />
            {msg && (
              <div role="alert" className={cn('rounded-md p-3 text-sm', 'bg-destructive/10 text-destructive-on-tint')}>
                {msg}
              </div>
            )}
          </div>
        )}
        {request.coverMessage && (
          <p data-testid="public-agreement-cover-message" className="whitespace-pre-line text-sm text-muted-foreground">
            {request.coverMessage}
          </p>
        )}
      </DocumentPaper>

      {live === 'signed' && (
        <div data-testid="public-agreement-signed" role="status" className="rounded-md bg-success/10 p-4 text-sm text-success-on-tint">
          {signedEmail ? (
            `Signed. We're emailing a copy to ${signedEmail}. If it doesn't arrive, contact ${parties.partnerName}.`
          ) : (
            <div className="space-y-3">
              <p>
                {signedOn
                  ? <>This agreement was signed on <time dateTime={signedOn.iso}>{signedOn.text}</time>.</>
                  : 'This agreement has been signed.'}
                {/* #10695: the API offers the copy only to the link that signed it. */}
                {!detail.signedCopyUrl && ` If you need a copy of the signed agreement, contact ${parties.partnerName}.`}
              </p>
              {detail.signedCopyUrl && (
                <a
                  href={publicApiPath(detail.signedCopyUrl)}
                  data-testid="public-agreement-download-signed"
                  className={BTN_SECONDARY}
                >
                  <Download className="h-4 w-4" />
                  Download signed copy
                </a>
              )}
            </div>
          )}
        </div>
      )}
      {live === 'declined' && (
        <div data-testid="public-agreement-declined" role="status" className="rounded-md bg-muted p-3 text-sm">
          {declinedHere || !declinedOn
            ? `Thanks — ${parties.partnerName} has been notified.`
            : <>This agreement was declined on <time dateTime={declinedOn.iso}>{declinedOn.text}</time>.</>}
        </div>
      )}
    </div>
  );
}

export default PublicAgreementView;
