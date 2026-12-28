// Typed fetch wrappers for the Executed Contract Documents API (Task 18
// routes, mounted under the contracts router at /contracts/contract-documents).
//
// Same idiom as contracts.ts / contractTemplates.ts: there is no generic
// apiClient — every call goes through fetchWithAuth (apps/web/src/stores/auth.ts),
// which injects the active orgId, refreshes tokens, and returns a raw Response.
// Callers keep full control over 401 handling and wrap mutations in runAction.
// Every route responds with a `{ data: ... }` envelope.

import { fetchWithAuth } from '../../stores/auth';
import { unwrapData, type Fetcher } from './serviceDeliverables';

const BASE = '/contracts/contract-documents';
const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** A `GET /contract-documents` list row — the executed document plus the
 *  joined display fields (template name/version, signer, quote number). */
export interface ContractDocument {
  id: string;
  orgId: string;
  contractId: string | null;
  /** Sent only to a reader who may open the contract; null otherwise and when not linked. */
  contractName?: string | null;
  quoteId: string | null;
  templateId: string;
  templateVersionId: string;
  templateName: string;
  templateVersionNumber: number;
  /** Evidence snapshot on the signed agreement itself (#8865 W1b). NULL on a
   *  legacy quote-sourced row whose acceptance was deleted before the back-fill
   *  — then `evidenceAvailable` is false. */
  signerName: string | null;
  signedAt: string | null;
  signerEmail: string | null;
  acceptanceOrigin: 'customer' | 'on_behalf' | null;
  acceptanceMethod: string | null;
  acceptanceReference: string | null;
  evidenceAvailable: boolean;
  sourceKind: 'quote' | 'request';
  agreementRequestId: string | null;
  mime: string;
  quoteNumber: string | null;
  byteSize: number;
  sha256: string;
  createdAt: string;
}

/** Spec §6 link-state filter. NOTE the asymmetry: the SERVER defaults an omitted
 *  `linked` to 'unlinked' (back-compat with the pre-Agreements Documents tab), so
 *  a caller that wants the whole inventory must say so. SignedAgreementsPage
 *  sends 'all' unless its "Unlinked only" chip is on. */
export type SignedAgreementLinkFilter = 'all' | 'linked' | 'unlinked';

export interface ListContractDocumentsQuery {
  contractId?: string;
  orgId?: string;
  linked?: SignedAgreementLinkFilter;
  /** @deprecated legacy spelling of `linked: 'unlinked'`; kept until no caller sends it. */
  unattached?: boolean;
}

function buildQuery(q: ListContractDocumentsQuery): string {
  const params = new URLSearchParams();
  if (q.contractId) params.set('contractId', q.contractId);
  if (q.orgId) params.set('orgId', q.orgId);
  if (q.linked) params.set('linked', q.linked);
  if (q.unattached) params.set('unattached', 'true');
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export function listContractDocuments(query: ListContractDocumentsQuery = {}): Promise<Response> {
  return fetchWithAuth(`${BASE}${buildQuery(query)}`);
}

/** #9312: every signed agreement of ONE org (linked or not), through a caller-
 *  supplied fetcher — the deliverable drawer runs inside the org record, whose
 *  org-pinned fetch must carry the request (see serviceDeliverables.ts). */
export async function listOrgSignedAgreements(f: Fetcher, orgId: string): Promise<ContractDocument[]> {
  return unwrapData<ContractDocument[]>(await f(`${BASE}${buildQuery({ orgId, linked: 'all' })}`));
}

export type SignedAgreementCopy = 'certified' | 'original';

/** Path for usePdfDownload. `certified` (default) is always a PDF — the
 *  agreement plus a signature certificate page; `original` streams the stored
 *  bytes under their stored MIME (a PDF, or an externally signed PNG/JPEG scan). */
export function contractDocumentPdfPath(id: string, copy: SignedAgreementCopy = 'certified'): string {
  return `${BASE}/${id}/pdf?copy=${copy}`;
}

const SIGNED_AGREEMENT_EXT: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
};

/** Saved filename for a signed agreement — same name the API puts in
 *  Content-Disposition. The certified copy is always a PDF; the original
 *  follows the stored MIME. */
export function signedAgreementFilename(
  doc: Pick<ContractDocument, 'id' | 'mime'>,
  copy: SignedAgreementCopy = 'certified',
): string {
  if (copy === 'certified') return `signed-agreement-${doc.id}.pdf`;
  return `signed-agreement-${doc.id}-original.${SIGNED_AGREEMENT_EXT[doc.mime] ?? 'pdf'}`;
}

/** Link-later: attach a previously-unattached document to a contract (the
 *  target contract must belong to the same org — the API rejects a mismatch
 *  with 404). */
export function linkContractDocument(id: string, contractId: string): Promise<Response> {
  return fetchWithAuth(`${BASE}/${id}`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({ contractId }),
  });
}
