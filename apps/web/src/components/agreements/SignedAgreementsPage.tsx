import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { setHashParams, useHashParam } from '@/lib/useHashParam';
import { keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { parseHashGrammar } from '@/lib/hashParams';
import { usePageHistory } from '@/lib/usePageHistory';
import { fetchAllOrganizationsFrom } from '../../lib/fetchAllOrganizations';
import type { AgreementRequestBucket } from '../../lib/api/agreementRequests';
import { usePermissions } from '../../lib/permissions';
import { PageHeader } from '../shared/PageHeader';
import RecordSignedAgreementDialog from './RecordSignedAgreementDialog';
import SendAgreementDialog from './SendAgreementDialog';
import AgreementRequestsTable from './AgreementRequestsTable';
import SignedAgreementsList from './SignedAgreementsList';
import { isSignedAgreementsAnchor } from './signedAgreementsAnchor';

export type StatusView = AgreementRequestBucket;
const STATUS_VIEWS: readonly StatusView[] = ['pending', 'signed', 'closed'];

/** The view alone: the page, the order, the search and the filter are of the organization that is left. */
function viewAcrossOrgSwitch(hash: string): string | null {
  const named = parseHashGrammar(hash, []).params.status?.[0];
  const view = STATUS_VIEWS.find((one) => one === named);
  return view ? `status=${view}` : null;
}

interface Organization {
  id: string;
  name: string;
}

export interface SignedAgreementsPageProps {
  /** Org-record embed: pin the list to one organization and hide the Organization column. */
  lockedOrgId?: string;
  /** Its name, where the host knows it: then the organizations are not read. */
  lockedOrgName?: string;
  /** Contract-detail embed: pin the list to one contract, hide the Contract column and the link action. */
  lockedContractId?: string;
  /** The view to open on. Default: signed. */
  defaultStatus?: StatusView;
}

/**
 * The signed-agreement inventory (spec §6) — every executed contract-document
 * snapshot the caller can read, not just the orphans the old Documents tab
 * showed. One component serves three surfaces: the standalone
 * /agreements/signed page, the org record (`lockedOrgId`) and contract detail
 * (`lockedContractId`), so there is no second table to keep in step.
 */
export default function SignedAgreementsPage({
  lockedOrgId,
  lockedOrgName,
  lockedContractId,
  defaultStatus = 'signed',
}: SignedAgreementsPageProps = {}) {
  const { t } = useTranslation('billing');
  usePageHistory();
  const locked = Boolean(lockedOrgId || lockedContractId);
  const { can } = usePermissions();
  // UX only — the record-signed route re-checks agreements:send server-side
  // (#9075 W2a moved it off agreements:write, OD7 B).
  const canRecord = can('agreements', 'send');
  // Sending creates a draft (write) and then sends it (send); server re-checks both.
  const canSendRequest = can('agreements', 'send') && can('agreements', 'write');
  const [recordOpen, setRecordOpen] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  // Asks the list that is shown to read again.
  const [reloadKey, setReloadKey] = useState(0);

  // `#status=pending|closed` (omitted for the signed view) with `unlinked=1`,
  // which filters the signed view and stays in the address while another view is
  // open. In an organization's record the keys stand beside the open tab, under
  // the prefix of this list. A contract's list keeps both to itself: nothing
  // that the address says about another list changes it.
  const prefix = lockedOrgId ? 'agreements.' : '';
  const [statusParam] = useHashParam(`${prefix}status`);
  const [unlinkedParam] = useHashParam(`${prefix}unlinked`);
  const [contractView, setContractView] = useState(defaultStatus);
  const status = lockedContractId ? contractView : STATUS_VIEWS.find((view) => view === statusParam) ?? defaultStatus;
  const unlinkedOnly = !lockedContractId && unlinkedParam === '1';
  useEffect(() => {
    if (!lockedContractId) return undefined;
    // The "under agreement" mark of the contract page names a signed one. Only a click
    // counts, not an address that still ends in it when this list is mounted again.
    const onHash = () => { if (isSignedAgreementsAnchor(window.location.hash)) setContractView('signed'); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [lockedContractId]);

  // Inside another page the address is that page's.
  useEffect(() => (locked ? undefined : keepHashAcrossOrgSwitch(() => viewAcrossOrgSwitch(window.location.hash))), [locked]);

  /** Shows a view; the one that is shown already is read again. `found`: a new row must be seen there, so no search or page hides it. */
  const show = (nextStatus: StatusView, nextUnlinked: boolean, found = false) => {
    if (nextStatus === status && nextUnlinked === unlinkedOnly) {
      setReloadKey((n) => n + 1);
      if (!found) return;
    }
    const own: Record<string, string> = lockedContractId ? {} : {
      [`${prefix}status`]: nextStatus === defaultStatus ? '' : nextStatus,
      [`${prefix}unlinked`]: nextUnlinked ? '1' : '',
    };
    // The page, the order and the search are of the view that is left. The list does
    // not go to page 1 by itself: the address that Back or a reload brings has its own.
    const left = nextStatus !== status ? ['page', 'sort', 'q'] : found ? ['page', 'q'] : ['page'];
    for (const key of left) own[`${lockedContractId ? 'agreements.' : prefix}${key}`] = '';
    // On its own page each view is a step of the history, as it always was.
    setHashParams(own, { push: !locked });
    // After the address, whose anchor would name the signed view again.
    if (lockedContractId) setContractView(nextStatus);
  };
  const toggleUnlinked = () => show(status, !unlinkedOnly);
  const selectStatus = (next: StatusView) => { if (next !== status) show(next, unlinkedOnly); };

  const [readNames, setOrgNames] = useState<Record<string, string>>({});
  const orgNames = useMemo(() => (lockedOrgId && lockedOrgName ? { [lockedOrgId]: lockedOrgName } : readNames), [lockedOrgId, lockedOrgName, readNames]);

  const orgNamed = Boolean(lockedOrgId && lockedOrgName);
  useEffect(() => {
    if (orgNamed) return;
    void (async () => {
      try {
        const list = await fetchAllOrganizationsFrom<Organization>('/orgs/organizations');
        setOrgNames(Object.fromEntries(list.map((o) => [o.id, o.name])));
      } catch {
        // Cosmetic org-name enrichment only — a failed GET just leaves the
        // organization column showing its '—' fallback. No toast.
      }
    })();
  }, [orgNamed]);

  /** After recording: the new agreement is on the signed view, and the unlinked
   *  filter would hide one that was filed against a contract. Without an answer
   *  the same view says whether it was recorded. */
  const showSigned = () => {
    setRecordOpen(false);
    show('signed', false, true);
  };

  const headerActions = (
    <>
      {canSendRequest && (
        <button
          type="button"
          onClick={() => setSendOpen(true)}
          data-testid="agreements-send-open"
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('agreements.signedPage.sendForSignature')}
        </button>
      )}
      {canRecord && (
        <button
          type="button"
          onClick={() => setRecordOpen(true)}
          data-testid="agreements-record-open"
          className={
            canSendRequest
              ? 'rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted'
              : 'rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90'
          }
        >
          {t('agreements.signedPage.recordSigned')}
        </button>
      )}
    </>
  );

  return (
    <div className="space-y-4" data-testid="signed-agreements-tab">
      {/* Inside an embed the surrounding section already names this list (the
          org record's <summary>, the contract page's own heading), so the
          header row there holds only the record button. The button lives in
          this row on all three surfaces. */}
      {!locked ? (
        <PageHeader title={t('agreements.signedPage.title')} description={t('agreements.signedPage.description')} actions={headerActions} />
      ) : (canRecord || canSendRequest) && (
        <div className="flex items-center justify-end gap-2">{headerActions}</div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2" data-testid="agreements-status-filter">
          {STATUS_VIEWS.map((view) => (
            <button
              key={view}
              type="button"
              onClick={() => selectStatus(view)}
              aria-pressed={status === view}
              data-testid={`agreements-status-${view}`}
              className={`rounded-full border px-3 py-1 text-xs font-medium ${
                status === view ? 'border-primary bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted'
              }`}
            >
              {/* i18n-dynamic: key built from the status view enum. */}
              {t(/* i18n-dynamic */ `agreements.signedPage.filter.${view}`)}
            </button>
          ))}
        </div>
        {status === 'signed' && !lockedContractId && (
          <button
            type="button"
            onClick={toggleUnlinked}
            aria-pressed={unlinkedOnly}
            data-testid="signed-agreements-unlinked-filter"
            className={`rounded-full border px-3 py-1 text-xs font-medium ${
              unlinkedOnly ? 'border-primary bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted'
            }`}
          >
            {t('agreements.signedPage.unlinkedOnly')}
          </button>
        )}
      </div>

      {status !== 'signed' ? (
        <AgreementRequestsTable
          bucket={status}
          lockedOrgId={lockedOrgId}
          lockedContractId={lockedContractId}
          orgNames={orgNames}
          reloadKey={reloadKey}
        />
      ) : (
        <SignedAgreementsList
          unlinkedOnly={unlinkedOnly}
          lockedOrgId={lockedOrgId}
          lockedContractId={lockedContractId}
          orgNames={orgNames}
          reloadKey={reloadKey}
        />
      )}

      {canRecord && (
        <RecordSignedAgreementDialog
          open={recordOpen}
          onClose={() => setRecordOpen(false)}
          lockedOrgId={lockedOrgId}
          lockedContractId={lockedContractId}
          onRecorded={showSigned}
          onResultUnknown={showSigned}
        />
      )}

      {canSendRequest && (
        <SendAgreementDialog
          open={sendOpen}
          onClose={() => setSendOpen(false)}
          lockedOrgId={lockedOrgId}
          lockedContractId={lockedContractId}
          onSent={(view = 'pending') => {
            setSendOpen(false);
            show(view, unlinkedOnly, true);
          }}
        />
      )}
    </div>
  );
}
