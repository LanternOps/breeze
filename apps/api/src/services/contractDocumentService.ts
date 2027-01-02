// Executed contract-document snapshots (Task 15 of the contract documents +
// enhanced proposals plan, docs/superpowers/plans/billing/
// 2026-07-16-contract-documents-and-enhanced-proposals.md).
//
// When a quote that embeds `contract` blocks is ACCEPTED, each block's pinned
// (immutable) template version is frozen into a standalone PDF and persisted to
// `contract_documents` — the legal record of exactly what the customer signed.
// This runs INSIDE the accept transaction (see quoteAcceptService.acceptQuote),
// so a failure here rolls the whole accept back: an acceptance is never recorded
// without its executed-document snapshot.
//
// Three concerns:
//  1. assertContractRenderDataComplete — the accept-time guard. A quote with
//     contract blocks whose pre-fetched render data is missing/incomplete
//     hard-fails (500) rather than silently skipping the snapshot.
//  2. buildContractHashParts — derive the HashableContractPart[] folded into the
//     acceptance content hash (version sha + fully-resolved variable set).
//  3. freezeSignedAgreement — the single writer for signed agreements (#8865
//     W1a): render + persist ONE contract_documents row (authored → small pdfkit
//     doc; uploaded → stored file bytes). Runs INSIDE the caller's transaction
//     on the bare `db`; a throw rolls the caller back. The HTML-form variable
//     map fills rendered_html and the acceptance hash; the `pdf: true` map fills
//     the pdfkit text. createExecutedDocuments is the quote-accept loop over it.
//     W1b: it also takes a `request` source and an externally signed copy
//     (`externalBytes`, stored verbatim), and writes the signer-evidence
//     snapshot (SignedAgreementEvidence) onto every row it inserts.

import { createHash } from 'node:crypto';
import PDFDocument from 'pdfkit';
import { and, desc, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { contractDocuments, contractTemplates, contractTemplateVersions } from '../db/schema/contractDocuments';
import { contracts } from '../db/schema/contracts';
import { quotes } from '../db/schema/quotes';
import { QuoteServiceError } from './quoteTypes';
import type { HashableContractPart } from './quoteContentHash';
import {
  renderContextFromQuote,
  resolveAutoVariables,
  substituteVariables,
  type AgreementRenderContext,
  type ContractBlockRenderData,
  type QuoteRow,
} from './contractTemplateRender';
import { renderRichTextIntoPdf } from './richTextPdf';
import { useFallbackFont } from './documentThemes';
import { sanitizeRichTextHtml } from './richTextSanitize';
import { formatDate } from './quotePdf';
import type { AuthContext } from '../middleware/auth';
import { captureException } from './sentry';
import { CURRENT_CERTIFICATE_VERSION } from './agreementCertificateVersion';

// Only the three fields this service reads off a quote_blocks row — the caller
// passes the full Drizzle rows, which satisfy this structurally.
type ContractBlockLike = { id: string; blockType: string; content: unknown };

// ---------------------------------------------------------------------------
// Variable resolution (auto + manual merge), duplicated in lockstep with
// contractTemplateRender.ts's render paths — same values must fill the executed
// document as filled the client-facing render and the acceptance hash.
// ---------------------------------------------------------------------------

function manualValuesOf(content: unknown): Record<string, string> {
  const raw = content && typeof content === 'object' && !Array.isArray(content)
    ? (content as Record<string, unknown>)
    : {};
  const mv = raw.variableValues;
  return mv && typeof mv === 'object' && !Array.isArray(mv) ? (mv as Record<string, string>) : {};
}

/** The fully-resolved variable set for one agreement: every AUTO variable
 *  derived from the render context (for a quote: `dates.effective` pinned to
 *  the accept date and money formatted in the persisted render locale)
 *  overlaid with the MANUAL variableValues. Deterministic given the context, so
 *  the accept path and any re-verification reconstruct the same map. For a
 *  quote the context's `renderLocale` is the value persisted on the acceptance
 *  row (quote_acceptances.render_locale) — never the partner's live language.
 *
 *  `pdf: true` is the map for text handed to pdfkit (the executed PDF): money
 *  goes through formatMoneyForPdf so WinAnsi Helvetica can encode it (fr-FR
 *  U+202F groupers → NBSP; ₹/₺/₩/₪ → ISO-code display in the SAME locale).
 *  The acceptance hash and rendered_html keep the HTML-form map — that is what
 *  the customer saw on screen, and existing hashes were computed from it. */
function resolvedValues(
  ctx: AgreementRenderContext,
  manualValues: Record<string, string>,
  opts: { pdf?: boolean } = {},
): Record<string, string> {
  return { ...resolveAutoVariables(ctx, { pdf: opts.pdf }), ...manualValues };
}

/** The quote-accept render context: effective date pinned, locale = the value
 *  persisted on the acceptance row. renderLocale is always set here, so the
 *  documentLocale/display-locale fallbacks in renderContextFromQuote never
 *  apply on the accept or re-verify path. */
function acceptContext(quote: QuoteRow, effectiveDate: string, renderLocale: string): AgreementRenderContext {
  return renderContextFromQuote(quote, { effectiveDate, renderLocale });
}

// ---------------------------------------------------------------------------
// Guard
// ---------------------------------------------------------------------------

/** Accept-time gate: every `contract` block on the quote MUST have a matching
 *  entry in the pre-fetched render data. A missing/incomplete set means the
 *  route failed to resolve the pinned versions (or a block was added after the
 *  fetch) — refuse the accept rather than record an acceptance with no legal
 *  snapshot. 500 because it's an internal invariant, not user input. */
export function assertContractRenderDataComplete(
  blocks: ContractBlockLike[],
  renderData: ContractBlockRenderData[] | undefined,
): void {
  const contractBlockIds = blocks.filter((b) => b.blockType === 'contract').map((b) => b.id);
  if (contractBlockIds.length === 0) return;
  const byBlockId = new Set((renderData ?? []).map((d) => d.blockId));
  for (const id of contractBlockIds) {
    if (!byBlockId.has(id)) {
      throw new QuoteServiceError(
        `Contract render data missing for block ${id}; refusing to record acceptance without its legal snapshot`,
        500,
        'CONTRACT_RENDER_DATA_MISSING',
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Acceptance-hash parts
// ---------------------------------------------------------------------------

/** Build the HashableContractPart[] folded into computeQuoteSha256 at accept
 *  time. renderData carries only `contract` blocks (loadContractBlockRenderData
 *  filters), so iterating it yields exactly one part per contract block. */
export function buildContractHashParts(
  blocks: ContractBlockLike[],
  renderData: ContractBlockRenderData[],
  quote: QuoteRow,
  effectiveDate: string,
  /** Locale the hash is computed under — persisted alongside it on the
   *  acceptance row. Re-verification MUST pass acceptanceRenderLocale(row). */
  renderLocale: string,
): HashableContractPart[] {
  const contentByBlockId = new Map(blocks.map((b) => [b.id, b.content]));
  const ctx = acceptContext(quote, effectiveDate, renderLocale);
  return renderData.map((data) => ({
    blockId: data.blockId,
    templateVersionSha256: data.versionSha256,
    resolvedVariables: resolvedValues(ctx, manualValuesOf(contentByBlockId.get(data.blockId))),
  }));
}

// ---------------------------------------------------------------------------
// PDF snapshot for an AUTHORED contract block
// ---------------------------------------------------------------------------

function ensureSpace(doc: PDFKit.PDFDocument, y: number, needed = 40): number {
  if (y > doc.page.height - doc.page.margins.bottom - needed) {
    doc.addPage();
    return doc.page.margins.top;
  }
  return y;
}

/** Render a small standalone PDF for one authored contract block: a branding
 *  header (template name + parties + effective date) over the already-substituted
 *  rich-text body, paginated via renderRichTextIntoPdf's caller-supplied
 *  ensureRoom (mirrors quotePdf.ts's agreement pages). */
async function renderAuthoredContractPdf(
  templateName: string,
  substitutedHtml: string,
  ctx: AgreementRenderContext,
): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  useFallbackFont(doc);
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (d: Buffer) => chunks.push(d));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const contentWidth = right - left;

  // ---- Branding header ----
  doc.fillColor('#111827').fontSize(18).font('Helvetica-Bold').text(templateName || 'Contract', left, 50, { width: contentWidth });
  // Empty seller/client names (null on the quote → '' in the context) drop out
  // of the meta line exactly as the pre-W1 null/undefined values did.
  const metaBits = [ctx.sellerName, ctx.clientName, `Effective ${formatDate(ctx.effectiveDate)}`]
    .filter((s): s is string => !!s && String(s).trim().length > 0)
    .join('   •   ');
  if (metaBits) doc.fillColor('#6b7280').fontSize(9.5).font('Helvetica').text(metaBits, left, doc.y + 4, { width: contentWidth });
  const ruleY = doc.y + 6;
  doc.moveTo(left, ruleY).lineTo(right, ruleY).lineWidth(1).strokeColor('#e5e7eb').stroke();

  // ---- Body ----
  // Set doc.y explicitly so renderRichTextIntoPdf's page-break detection
  // (beforeDocY vs doc.y) starts from the body origin, not the header cursor.
  doc.y = ruleY + 14;
  const ensureRoom = (needed: number): number => ensureSpace(doc, doc.y, needed);
  renderRichTextIntoPdf(doc, substitutedHtml, { x: left, width: contentWidth, startY: doc.y, ensureRoom });

  doc.end();
  return done;
}

// ---------------------------------------------------------------------------
// Persist executed documents
// ---------------------------------------------------------------------------

/** What to freeze for one agreement: the pinned template version's content.
 *  Authored → bodyHtml is substituted and drawn by pdfkit; uploaded → fileData
 *  is stored verbatim. */
export interface SignedAgreementRender {
  sourceType: 'authored' | 'uploaded';
  bodyHtml: string | null;
  fileData: Buffer | null;
  templateName: string;
  versionSha256: string;
}

/** Signer-evidence snapshot persisted on the signed agreement itself (#8865
 *  W1b, spec §4.2) so it survives deletion of the quote / request.
 *  Quote family: mirrors the quote_acceptances row (contentSha256 =
 *  quote_sha256, contentHashVersion = its hash_version — 2 today). Request
 *  family: computeAgreementSha256, version 1. */
export interface SignedAgreementEvidence {
  signerName: string;
  signerEmail: string | null;
  signedAt: Date;
  signerIp: string | null;
  signerUserAgent: string | null;
  acceptanceOrigin: 'customer' | 'on_behalf';
  acceptanceMethod: string;
  acceptanceReference: string | null;
  recordedByUserId: string | null;
  contentSha256: string;
  contentHashVersion: number;
  acceptanceRenderLocale: string;
}

/** Where the signature came from. The diagnostics-only members (`blockId` on a
 *  quote, `label` on a request) feed log/Sentry/error text and are NEVER
 *  persisted. */
export type SignedAgreementSource =
  | { kind: 'quote'; quoteId: string; quoteAcceptanceId: string; blockId: string }
  | { kind: 'request'; agreementRequestId: string; label?: string | null };

/** MIME types an externally signed copy may be stored as (spec §3.4). */
export type SignedAgreementExternalMime = 'application/pdf' | 'image/png' | 'image/jpeg';

export interface FreezeSignedAgreementInput {
  source: SignedAgreementSource;
  orgId: string;
  contractId: string | null;
  templateId: string;
  templateVersionId: string;
  render: SignedAgreementRender;
  ctx: AgreementRenderContext;
  manualValues: Record<string, string>;
  evidence: SignedAgreementEvidence;
  /** An externally signed copy (record-signed upload). When present the
   *  template is NOT rendered: the bytes are stored verbatim under the caller's
   *  sniffed `mime` and rendered_html is NULL. */
  externalBytes?: { data: Buffer; mime: SignedAgreementExternalMime };
  /** Quote path only: a raw {{token}} left after substitution is logged and
   *  blanked (the send gate should make it unreachable, and an accept must not
   *  fail on it after the customer signed). Request paths pass false and the
   *  freeze throws 422 AGREEMENT_VARIABLES_UNRESOLVED instead. */
  allowUnresolvedFallback: boolean;
}

/** Diagnostics text for a source — log/Sentry/error messages only. */
function describeSource(source: SignedAgreementSource): string {
  return source.kind === 'quote'
    ? `blockId=${source.blockId} quoteId=${source.quoteId}`
    : `agreementRequestId=${source.agreementRequestId}${source.label ? ` label=${JSON.stringify(source.label)}` : ''}`;
}

/** Freeze ONE signed agreement into a `contract_documents` row — the single
 *  writer for signed agreements (#8865 W1a).
 *
 *  Invariant: runs INSIDE the caller's transaction on the bare `db` (the
 *  caller's withDbAccessContext transaction is the ambient connection), so a
 *  throw here rolls the caller back — an acceptance is never recorded without
 *  its legal snapshot. The HTML-form variable map fills `rendered_html` (and is
 *  what the acceptance hash folds, via buildContractHashParts); the `pdf: true`
 *  map fills the text pdfkit draws. */
export async function freezeSignedAgreement(input: FreezeSignedAgreementInput): Promise<{ id: string; sha256: string }> {
  const { render, ctx, source } = input;
  let pdf: Buffer;
  let renderedHtml: string | null;
  let mime: string = 'application/pdf';

  if (input.externalBytes) {
    // Externally signed copy: the uploaded bytes ARE the signed agreement, so
    // the template is not rendered (and its variables cannot be unresolved).
    if (input.externalBytes.data.length === 0) {
      throw new QuoteServiceError(
        `Externally signed copy for ${describeSource(source)} is empty`,
        500,
        'CONTRACT_RENDER_DATA_MISSING',
      );
    }
    pdf = input.externalBytes.data;
    mime = input.externalBytes.mime;
    renderedHtml = null;
  } else if (render.sourceType === 'uploaded') {
    if (!render.fileData) {
      // A published uploaded version with no stored bytes can't be snapshotted —
      // fail rather than persist an empty legal record.
      throw new QuoteServiceError(
        source.kind === 'quote'
          ? `Uploaded contract block ${source.blockId} has no stored file to snapshot`
          : `Uploaded agreement template for ${describeSource(source)} has no stored file to snapshot`,
        500,
        'CONTRACT_RENDER_DATA_MISSING',
      );
    }
    pdf = render.fileData; // the stored file, verbatim
    renderedHtml = null;
  } else {
    // Two substitutions from one body: the HTML-form map for rendered_html
    // (byte-identical to the client-facing render + hash inputs) and the
    // pdf-safe map for the bytes pdfkit draws (#3777 review F3 — parity with
    // loadContractPdfInputs in contractTemplateRender.ts).
    const values = resolvedValues(ctx, input.manualValues);
    const pdfValues = resolvedValues(ctx, input.manualValues, { pdf: true });
    const first = substituteVariables(render.bodyHtml ?? '', values);
    let html = first.html;
    let pdfHtml = substituteVariables(render.bodyHtml ?? '', pdfValues).html;
    if (first.missing.length > 0) {
      if (!input.allowUnresolvedFallback) {
        throw new QuoteServiceError(
          `Agreement variables unresolved: ${[...first.missing].sort().join(', ')}`,
          422,
          'AGREEMENT_VARIABLES_UNRESOLVED',
        );
      }
      // The send gate (findUnresolvedVariables, Task 12) should make this
      // unreachable, but a raw {{token}} must never reach an executed legal PDF.
      console.error('[contractDocumentService] unresolved variable(s) at accept-time snapshot', {
        ...(source.kind === 'quote'
          ? { blockId: source.blockId, quoteId: source.quoteId }
          : { agreementRequestId: source.agreementRequestId }),
        missing: first.missing,
      });
      captureException(new Error(
        `[contractDocumentService] unresolved variable(s) at accept-time snapshot: ${describeSource(source)} missing=${first.missing.join(',')}`
      ));
      const blanks = Object.fromEntries(first.missing.map((n) => [n, '']));
      html = substituteVariables(html, blanks).html;
      pdfHtml = substituteVariables(pdfHtml, blanks).html;
    }
    // Re-sanitize the FINAL substituted HTML before it becomes the executed legal
    // record: a variable value substituted into an href (`<a href="{{link}}">`)
    // is HTML-escaped but not scheme-checked, so a `javascript:`/protocol-relative
    // value would otherwise land in the stored rendered_html AND the generated PDF
    // as a live /URI annotation. Write-time sanitize predates the substitution
    // (same defense as the serving-point render paths).
    html = sanitizeRichTextHtml(html);
    pdfHtml = sanitizeRichTextHtml(pdfHtml);
    renderedHtml = html;
    pdf = await renderAuthoredContractPdf(render.templateName, pdfHtml, ctx);
  }

  const sha256 = createHash('sha256').update(pdf).digest('hex');
  const { evidence } = input;
  const [row] = await db
    .insert(contractDocuments)
    .values({
      orgId: input.orgId,
      // source_kind is the durable discriminator; the matching FK is always set
      // here (contract_documents_one_source_chk). Diagnostics-only members
      // (blockId / label) are deliberately not spread into the row.
      sourceKind: source.kind,
      ...(source.kind === 'quote'
        ? { quoteId: source.quoteId, quoteAcceptanceId: source.quoteAcceptanceId }
        : { agreementRequestId: source.agreementRequestId }),
      contractId: input.contractId,
      templateId: input.templateId,
      templateVersionId: input.templateVersionId,
      renderedHtml,
      pdfData: pdf,
      mime,
      byteSize: pdf.length,
      sha256,
      // The certificate wording version this signature renders with, forever
      // (#10513). Not evidence the client supplied, so not in `evidence`.
      certificateVersion: CURRENT_CERTIFICATE_VERSION,
      signerName: evidence.signerName,
      signerEmail: evidence.signerEmail,
      signedAt: evidence.signedAt,
      signerIp: evidence.signerIp,
      signerUserAgent: evidence.signerUserAgent,
      acceptanceOrigin: evidence.acceptanceOrigin,
      acceptanceMethod: evidence.acceptanceMethod,
      acceptanceReference: evidence.acceptanceReference,
      recordedByUserId: evidence.recordedByUserId,
      contentSha256: evidence.contentSha256,
      contentHashVersion: evidence.contentHashVersion,
      acceptanceRenderLocale: evidence.acceptanceRenderLocale,
      // The template name as it is NOW, at signing (#10294): every path
      // (authored, uploaded template, external upload) and both sources. A
      // later rename must never change the signed record's certificate.
      templateNameSnapshot: render.templateName.trim() || null,
    })
    .returning({ id: contractDocuments.id });
  return { id: row!.id, sha256 };
}

/** Freeze every contract block into a `contract_documents` row. Runs inside the
 *  accept transaction (quoteAcceptService), AFTER the billing-contract loop so
 *  `contractIds` exists and BEFORE the final quote re-select. Returns the
 *  inserted document ids. A thrown error (e.g. an uploaded block with no bytes)
 *  rolls the whole accept back — the atomicity requirement. Delegates each
 *  block to freezeSignedAgreement with one quote render context. */
export async function createExecutedDocuments(
  quote: QuoteRow,
  acceptanceId: string,
  contractIds: string[],
  renderData: ContractBlockRenderData[],
  blocks: ContractBlockLike[],
  effectiveDate: string,
  /** Same locale folded into the acceptance hash (quote_acceptances.render_locale). */
  renderLocale: string,
  /** The acceptance's evidence snapshot (#8865 W1b), written onto every frozen
   *  block so it outlives the quote. Never folded into any hash. */
  evidence: SignedAgreementEvidence,
): Promise<string[]> {
  if (renderData.length === 0) return [];

  const contentByBlockId = new Map(blocks.map((b) => [b.id, b.content]));
  // Link every executed document to the FIRST created billing contract:
  // buildContractSpecsFromQuote emits monthly-then-annual in a stable order, so
  // contractIds[0] is deterministic. The snapshot is a quote-level legal artifact
  // (not per-contract), so any single stable link is correct; null when the quote
  // produced no billing contract (e.g. a one-time-only quote with a contract block).
  const contractId = contractIds[0] ?? null;
  const ctx = acceptContext(quote, effectiveDate, renderLocale);

  const insertedIds: string[] = [];
  for (const data of renderData) {
    const { id } = await freezeSignedAgreement({
      source: { kind: 'quote', quoteId: quote.id, quoteAcceptanceId: acceptanceId, blockId: data.blockId },
      orgId: quote.orgId,
      contractId,
      templateId: data.templateId,
      templateVersionId: data.templateVersionId,
      render: {
        sourceType: data.sourceType,
        bodyHtml: data.bodyHtml,
        fileData: data.fileData,
        templateName: data.templateName,
        versionSha256: data.versionSha256,
      },
      ctx,
      manualValues: manualValuesOf(contentByBlockId.get(data.blockId)),
      evidence,
      allowUnresolvedFallback: true,
    });
    insertedIds.push(id);
  }
  return insertedIds;
}

// ---------------------------------------------------------------------------
// Task 18: API surfaces for executed documents — list (per-contract or
// unattached), stream the raw PDF, and link a previously-unattached document
// to a contract after the fact.
// ---------------------------------------------------------------------------

// Every code this service actually raises — literal union so a typo'd/renamed
// code is a compile error, not a silently-mismatched string. Same idiom as
// ContractTemplateServiceErrorCode.
export type ContractDocumentServiceErrorCode =
  | 'DOCUMENT_NOT_FOUND'
  | 'ORG_DENIED'
  | 'ALREADY_LINKED'
  | 'CONTRACT_NOT_FOUND'
  | 'DOCUMENT_LINK_FAILED';

export class ContractDocumentServiceError extends Error {
  constructor(
    message: string,
    // Literal union (not number) so Hono's c.json(status) overloads accept it
    // directly — same idiom as ContractTemplateServiceError.
    public status: 400 | 403 | 404 | 409 | 500,
    public code: ContractDocumentServiceErrorCode,
  ) {
    super(message);
    this.name = 'ContractDocumentServiceError';
  }
}

export type ContractDocumentRow = typeof contractDocuments.$inferSelect;

/** Spec §6: the Signed agreements list's link-state filter. */
export type SignedAgreementLinkFilter = 'all' | 'linked' | 'unlinked';

/** A `GET /contract-documents` list row: the raw document plus the joined
 *  display fields the web layer needs (template name/version, signer, quote
 *  number) so it never has to round-trip pdf_data or make N follow-up calls. */
export interface ContractDocumentListRow {
  id: string;
  orgId: string;
  contractId: string | null;
  /** Null when not linked, or when this reader may not open the contract. */
  contractName: string | null;
  quoteId: string | null;
  templateId: string;
  templateVersionId: string;
  templateName: string;
  templateVersionNumber: number;
  /** Evidence snapshot (#8865 W1b) — read from contract_documents itself, so it
   *  survives deletion of the quote / request. NULL on a legacy quote-sourced
   *  row whose acceptance was deleted before the back-fill. */
  signerName: string | null;
  signedAt: Date | null;
  signerEmail: string | null;
  acceptanceOrigin: 'customer' | 'on_behalf' | null;
  acceptanceMethod: string | null;
  acceptanceReference: string | null;
  /** `signedAt !== null` — false means "accepted via quote, evidence unavailable". */
  evidenceAvailable: boolean;
  sourceKind: 'quote' | 'request';
  agreementRequestId: string | null;
  mime: string;
  quoteNumber: string | null;
  byteSize: number;
  sha256: string;
  createdAt: Date;
}

/** List documents visible to `auth`, optionally narrowed to one contract, to one
 *  organization, or by link state. `contractId` takes priority over `linked` /
 *  `unattached` if both are somehow passed — the caller's org-access
 *  condition (Shape-1 direct org_id) is ANDed in regardless, so a contractId
 *  belonging to an org outside the caller's access simply yields an empty
 *  list rather than leaking rows via app-layer filtering alone (RLS agrees). */
export async function listContractDocuments(
  auth: AuthContext,
  opts: {
    contractId?: string; orgId?: string; unattached?: boolean; linked?: SignedAgreementLinkFilter;
    /** Which contracts this reader may open (`contractAccessConditions`); left out = none is named. */
    contractReadable?: SQL[];
  } = {},
): Promise<ContractDocumentListRow[]> {
  const conditions: SQL[] = [];
  const accessCond = auth.orgCondition(contractDocuments.orgId);
  if (accessCond) conditions.push(accessCond);
  // orgId NARROWS within what the caller may already read — ANDed on top of
  // orgCondition, never in place of it, so it can only ever subtract rows.
  if (opts.orgId) conditions.push(eq(contractDocuments.orgId, opts.orgId));
  if (opts.contractId) {
    conditions.push(eq(contractDocuments.contractId, opts.contractId));
  } else {
    // Explicit `linked` wins; `unattached` is its legacy spelling; the service's
    // own default matches the route's so a direct service caller behaves the same.
    const linked = opts.linked ?? (opts.unattached === false ? 'all' : 'unlinked');
    if (linked === 'unlinked') conditions.push(isNull(contractDocuments.contractId));
    else if (linked === 'linked') conditions.push(isNotNull(contractDocuments.contractId));
  }

  return db
    .select({
      id: contractDocuments.id,
      orgId: contractDocuments.orgId,
      contractId: contractDocuments.contractId,
      contractName: contracts.name,
      quoteId: contractDocuments.quoteId,
      templateId: contractDocuments.templateId,
      templateVersionId: contractDocuments.templateVersionId,
      templateName: contractTemplates.name,
      templateVersionNumber: contractTemplateVersions.versionNumber,
      signerName: contractDocuments.signerName,
      signedAt: contractDocuments.signedAt,
      signerEmail: contractDocuments.signerEmail,
      acceptanceOrigin: contractDocuments.acceptanceOrigin,
      acceptanceMethod: contractDocuments.acceptanceMethod,
      acceptanceReference: contractDocuments.acceptanceReference,
      evidenceAvailable: sql<boolean>`${contractDocuments.signedAt} IS NOT NULL`,
      sourceKind: contractDocuments.sourceKind,
      agreementRequestId: contractDocuments.agreementRequestId,
      mime: contractDocuments.mime,
      quoteNumber: quotes.quoteNumber,
      byteSize: contractDocuments.byteSize,
      sha256: contractDocuments.sha256,
      createdAt: contractDocuments.createdAt,
    })
    .from(contractDocuments)
    .innerJoin(contractTemplates, eq(contractDocuments.templateId, contractTemplates.id))
    .innerJoin(contractTemplateVersions, eq(contractDocuments.templateVersionId, contractTemplateVersions.id))
    .leftJoin(quotes, eq(contractDocuments.quoteId, quotes.id))
    .leftJoin(contracts, opts.contractReadable
      ? and(eq(contracts.id, contractDocuments.contractId), eq(contracts.orgId, contractDocuments.orgId), ...opts.contractReadable)
      : sql`false`)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(contractDocuments.createdAt));
}

/** Fetch-by-id + org-access gate, shared by the pdf-stream and link paths. */
async function getDocumentOr404(auth: AuthContext, id: string): Promise<ContractDocumentRow> {
  const [row] = await db.select().from(contractDocuments).where(eq(contractDocuments.id, id)).limit(1);
  if (!row) throw new ContractDocumentServiceError('Contract document not found', 404, 'DOCUMENT_NOT_FOUND');
  if (!auth.canAccessOrg(row.orgId)) {
    throw new ContractDocumentServiceError('Organization access denied', 403, 'ORG_DENIED');
  }
  return row;
}

/** The raw bytes + metadata for `GET /contract-documents/:id/pdf`. */
export async function getContractDocumentPdf(
  auth: AuthContext,
  id: string,
): Promise<{ orgId: string; pdfData: Buffer; mime: string; byteSize: number; sha256: string }> {
  const doc = await getDocumentOr404(auth, id);
  return {
    orgId: doc.orgId,
    pdfData: doc.pdfData,
    mime: doc.mime,
    byteSize: doc.byteSize,
    sha256: doc.sha256,
  };
}

/**
 * Link-later: attach a previously-unattached document (contract_id NULL — the
 * common case for a quote accepted before its billing contract existed, or a
 * contract created after the fact) to a contract. The target contract MUST
 * belong to the SAME org as the document — a document is an org-owned legal
 * record and never crosses org boundaries, even when the caller's token can
 * access both orgs. Mismatch and not-found collapse to the same 404
 * message/code (sibling idiom: groups.ts / alerts/rules.ts "not found or
 * belongs to a different organization") so the response never signals
 * whether a same-ID contract exists in another tenant.
 */
export async function linkContractDocument(
  auth: AuthContext,
  id: string,
  contractId: string,
): Promise<ContractDocumentRow> {
  const doc = await getDocumentOr404(auth, id);

  // Link-later is for UNATTACHED documents only. A document already filed under a
  // contract must not be silently re-filed under a different billing contract —
  // that would rewrite an executed legal record's linkage. Reject with 409.
  if (doc.contractId !== null) {
    throw new ContractDocumentServiceError(
      'Contract document is already linked to a contract',
      409,
      'ALREADY_LINKED',
    );
  }

  const [contract] = await db
    .select({ id: contracts.id, orgId: contracts.orgId })
    .from(contracts)
    .where(eq(contracts.id, contractId))
    .limit(1);
  if (!contract || contract.orgId !== doc.orgId) {
    throw new ContractDocumentServiceError(
      'Contract not found or belongs to a different organization',
      404,
      'CONTRACT_NOT_FOUND',
    );
  }

  // `contract_id IS NULL` in the predicate makes the unattached check above
  // atomic: of two concurrent links only one matches, and the loser gets the
  // same 409 as a sequential second link (W14 quorum QW5) — an executed record
  // is never silently re-filed.
  const [updated] = await db
    .update(contractDocuments)
    .set({ contractId })
    .where(and(eq(contractDocuments.id, id), isNull(contractDocuments.contractId)))
    .returning();
  if (!updated) {
    // Zero rows: either a concurrent link won (409) or the row went away (404).
    const [now] = await db.select({ contractId: contractDocuments.contractId })
      .from(contractDocuments).where(eq(contractDocuments.id, id)).limit(1);
    if (!now) throw new ContractDocumentServiceError('Contract document not found', 404, 'DOCUMENT_NOT_FOUND');
    if (now.contractId !== null) {
      throw new ContractDocumentServiceError('Contract document is already linked to a contract', 409, 'ALREADY_LINKED');
    }
    throw new ContractDocumentServiceError('Failed to link contract document', 500, 'DOCUMENT_LINK_FAILED');
  }
  return updated;
}
