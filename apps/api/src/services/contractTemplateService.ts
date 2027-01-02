import { createHash } from 'node:crypto';
import { EncryptedPDFError } from 'pdf-lib';
import { MAX_PDF_LOAD_DECODED_BYTES, PdfLoadLimitError, loadPdfDocument } from './pdfLoadLimits';
import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type {
  ContractTemplateOwnership,
  ContractVariable,
  CreateContractTemplateInput,
  UpdateContractTemplateInput,
} from '@breeze/shared';
import { AUTO_CONTRACT_VARIABLES } from '@breeze/shared';
import { db } from '../db';
import { contractTemplates, contractTemplateVersions, contractDocuments, quoteBlocks } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import {
  sanitizeRichTextHtmlWithReport,
  richTextStripWarning,
  type RichTextStripWarning,
} from './richTextSanitize';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
  PartnerWideWriteDeniedError,
} from './partnerWideAccess';

// Re-exported for back-compat / single-import convenience, mirroring
// configurationPolicy.ts — routes and AI tools can import the capability gate
// straight from here without also reaching into partnerWideAccess.ts.
export { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE, PartnerWideWriteDeniedError };

/** Spec §6: what a template is used by — the editor header and the archive confirm. */
export interface TemplateUsage { quoteCount: number; signedCount: number }

export type TemplateRow = typeof contractTemplates.$inferSelect;
export type VersionRow = typeof contractTemplateVersions.$inferSelect;
// listTemplates' latestVersion omits the binary fileData column — a list
// response has no business round-tripping a multi-MB PDF buffer per row
// (only GET /:id/versions/:versionId/file streams that). Adjusted from the
// original TemplateRow & { latestVersion: VersionRow | null } shape to keep
// list responses lean.
export type VersionSummary = Omit<VersionRow, 'fileData'>;
/** Without the text either: a list row needs its number and variables, and `latestVersion` often carries the same text. */
export type PublishedVersionSummary = Omit<VersionSummary, 'bodyHtml'>;
export type TemplateWithLatest = TemplateRow & {
  latestVersion: VersionSummary | null;
  /** The newest version with the status `published`: a later draft does not take it away. */
  latestPublishedVersion: PublishedVersionSummary | null;
};

// ---------------------------------------------------------------------------
// Read-side ownership DTOs
// ---------------------------------------------------------------------------
//
// TemplateRow/VersionRow are Drizzle-inferred straight off the table shape,
// so orgId/partnerId show up as two independent `string | null` columns —
// refactoring the inferred type itself would mean hand-maintaining a parallel
// schema-shaped type forever. Instead, narrow at the serialization boundary:
// deriveTemplateOwnership converts the two nullable columns into the
// discriminated ContractTemplateOwnership shape (packages/shared/validators/
// contractTemplates.ts) that API responses actually go out as. Routes
// (routes/contracts/templates.ts) call this on every row before it hits
// `c.json(...)` — see serializeTemplate/serializeVersion there.

/** A `contract_templates` row as it goes out over the API — `ownerScope` replaces the raw orgId/partnerId pair. */
export type TemplateDTO = Omit<TemplateRow, 'orgId' | 'partnerId'> & ContractTemplateOwnership;
/** A version row (already stripped of the binary fileData column) as it goes out over the API. */
export type VersionSummaryDTO = Omit<VersionSummary, 'orgId' | 'partnerId'> & ContractTemplateOwnership;
export type PublishedVersionSummaryDTO = Omit<PublishedVersionSummary, 'orgId' | 'partnerId'> & ContractTemplateOwnership;
export type TemplateWithLatestDTO = TemplateDTO & {
  latestVersion: VersionSummaryDTO | null;
  latestPublishedVersion: PublishedVersionSummaryDTO | null;
};
export type TemplateDetailDTO = TemplateDTO & { versions: VersionSummaryDTO[] };

/**
 * Narrows a row's independent `orgId`/`partnerId` columns into the
 * discriminated `ContractTemplateOwnership` shape. The DB CHECK constraint
 * (and createTemplate's own branch above) guarantees exactly one is set —
 * this throws rather than silently guessing if that invariant is ever
 * violated, since a row reaching serialization with neither/both set would
 * mean the constraint itself was bypassed (a real bug, not a shape to paper
 * over with a fallback).
 */
export function deriveTemplateOwnership<T extends { orgId: string | null; partnerId: string | null }>(
  row: T
): Omit<T, 'orgId' | 'partnerId'> & ContractTemplateOwnership {
  const { orgId, partnerId, ...rest } = row;
  if (orgId !== null && partnerId === null) {
    return { ...rest, ownerScope: 'organization', orgId, partnerId: null } as Omit<T, 'orgId' | 'partnerId'> &
      ContractTemplateOwnership;
  }
  if (orgId === null && partnerId !== null) {
    return { ...rest, ownerScope: 'partner', orgId: null, partnerId } as Omit<T, 'orgId' | 'partnerId'> &
      ContractTemplateOwnership;
  }
  throw new Error(
    `Contract template ownership invariant violated: orgId=${String(orgId)} partnerId=${String(partnerId)}`
  );
}

// Every code this service (and contractTemplateRender.ts's shared VERSION_NOT_FOUND
// throw) actually raises — literal union so a typo'd/renamed code is a compile
// error, not a silently-mismatched string. Same idiom as QuoteServiceErrorCode
// in quoteTypes.ts.
export type ContractTemplateServiceErrorCode =
  | 'ORG_DENIED'
  | 'TEMPLATE_NOT_FOUND'
  | 'VERSION_NOT_FOUND'
  | 'PARTNER_SCOPE_REQUIRED'
  | 'VALIDATION_ERROR'
  | 'TEMPLATE_CREATE_FAILED'
  | 'TEMPLATE_UPDATE_FAILED'
  | 'TEMPLATE_ARCHIVED'
  | 'TEMPLATE_NOT_ARCHIVED'
  | 'VERSION_CREATE_FAILED'
  | 'FILE_TOO_LARGE'
  | 'INVALID_FILE'
  | 'ENCRYPTED_FILE'
  | 'VERSION_IMMUTABLE'
  | 'VERSION_MISSING_FILE'
  | 'VERSION_PUBLISH_FAILED'
  | 'VERSION_NOT_PUBLISHED'
  | 'TEMPLATE_NOT_VISIBLE';

export class ContractTemplateServiceError extends Error {
  constructor(
    message: string,
    // Literal union (not number) so Hono's c.json(status) overloads accept it
    // directly — same idiom as QuoteServiceError in quoteTypes.ts.
    public status: 400 | 403 | 404 | 409 | 413 | 422 | 500,
    public code: ContractTemplateServiceErrorCode
  ) {
    super(message);
    this.name = 'ContractTemplateServiceError';
  }
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const PDF_MAGIC = '%PDF-';

// Matches the token used inside `{{ name }}` placeholders in an authored
// template body. Kept in lockstep with contractVariableSchema's `name`
// pattern in packages/shared/src/validators/contractTemplates.ts — a token
// that wouldn't validate as a variable name is not scanned as one.
const VARIABLE_TOKEN_RE = /\{\{\s*([a-z][a-z0-9_.]{0,63})\s*\}\}/g;

// ---------------------------------------------------------------------------
// Access helpers
// ---------------------------------------------------------------------------

/**
 * Dual-axis app-layer read condition (mirrors ticketFormAccessCondition /
 * policyAccessCondition): org rows the caller can reach OR the caller's own
 * partner's partner-wide rows. RLS is stricter — org tokens never see
 * partner-wide rows — so the partner branch is gated on partner scope to keep
 * app and DB agreeing.
 */
function templateAccessCondition(auth: AuthContext): SQL | undefined {
  const orgCond = auth.orgCondition(contractTemplates.orgId);
  if (!orgCond) return undefined; // system scope — no filter needed
  if (auth.scope === 'partner' && auth.partnerId) {
    return sql`(${orgCond} OR (${contractTemplates.orgId} IS NULL AND ${contractTemplates.partnerId} = ${auth.partnerId}))`;
  }
  return orgCond;
}

/**
 * Partner-wide administration gate (epic #2135, mirrors
 * updateConfigPolicy/deleteConfigPolicy): a partner-wide template (orgId
 * NULL) is readable by any member of the partner but administrable only with
 * canManagePartnerWidePolicies; an org-owned template requires ordinary org
 * access. Enforced here (service layer) so every caller — routes, AI tools,
 * future workers — hits the same gate, not just HTTP.
 */
function assertTemplateWriteAccess(auth: AuthContext, template: Pick<TemplateRow, 'orgId' | 'partnerId'>): void {
  if (template.orgId === null) {
    if (!canManagePartnerWidePolicies(auth)) throw new PartnerWideWriteDeniedError();
    return;
  }
  if (!auth.canAccessOrg(template.orgId)) {
    throw new ContractTemplateServiceError('Organization access denied', 403, 'ORG_DENIED');
  }
}

/**
 * Read-access gate for a single template fetched by id (list filtering
 * doesn't apply here — the row is already in hand). Mirrors
 * assertTemplateWriteAccess's ownership branches but is deliberately more
 * permissive on the partner-wide branch: per templateAccessCondition's
 * contract, ANY member of the owning partner can read a partner-wide
 * template, not just partner-wide administrators.
 */
function assertTemplateReadAccess(auth: AuthContext, template: Pick<TemplateRow, 'orgId' | 'partnerId'>): void {
  if (template.orgId === null) {
    if (auth.scope === 'system') return;
    if (auth.scope === 'partner' && auth.partnerId === template.partnerId) return;
    throw new ContractTemplateServiceError('Organization access denied', 403, 'ORG_DENIED');
  }
  if (!auth.canAccessOrg(template.orgId)) {
    throw new ContractTemplateServiceError('Organization access denied', 403, 'ORG_DENIED');
  }
}

async function getTemplateOr404(id: string): Promise<TemplateRow> {
  const [row] = await db.select().from(contractTemplates).where(eq(contractTemplates.id, id)).limit(1);
  if (!row) throw new ContractTemplateServiceError('Contract template not found', 404, 'TEMPLATE_NOT_FOUND');
  return row;
}

async function getVersionOr404(versionId: string, templateId: string): Promise<VersionRow> {
  const [row] = await db
    .select()
    .from(contractTemplateVersions)
    .where(and(eq(contractTemplateVersions.id, versionId), eq(contractTemplateVersions.templateId, templateId)))
    .limit(1);
  if (!row) throw new ContractTemplateServiceError('Contract template version not found', 404, 'VERSION_NOT_FOUND');
  return row;
}

/** Version numbers allocate per template: max existing + 1 (starts at 1). */
async function nextVersionNumber(templateId: string): Promise<number> {
  const [row] = await db
    .select({ maxVersion: sql<number | null>`max(${contractTemplateVersions.versionNumber})` })
    .from(contractTemplateVersions)
    .where(eq(contractTemplateVersions.templateId, templateId));
  return (row?.maxVersion ?? 0) + 1;
}

/** Scan `{{ name }}` tokens out of an authored body, deduped, classified auto/manual. */
function scanDeclaredVariables(html: string): ContractVariable[] {
  const names = new Set<string>();
  VARIABLE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = VARIABLE_TOKEN_RE.exec(html)) !== null) {
    names.add(match[1]!);
  }
  return Array.from(names).map((name) => ({
    name,
    kind: (AUTO_CONTRACT_VARIABLES as readonly string[]).includes(name) ? 'auto' : 'manual',
  }));
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

export async function listTemplates(auth: AuthContext, opts?: { includeArchived?: boolean }): Promise<TemplateWithLatest[]> {
  const conditions: SQL[] = [];
  const accessCond = templateAccessCondition(auth);
  if (accessCond) conditions.push(accessCond);
  if (!opts?.includeArchived) conditions.push(eq(contractTemplates.status, 'active'));

  const templates = await db
    .select()
    .from(contractTemplates)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(contractTemplates.updatedAt));
  if (templates.length === 0) return [];

  const ids = templates.map((t) => t.id);
  // Ordered desc by versionNumber so the first row seen per templateId is the
  // latest — cheaper than a per-template query or a window function the mock
  // harness can't express. fileData is deliberately excluded (see
  // VersionSummary) so a multi-MB uploaded PDF never gets pulled out of
  // Postgres just to compute a list row's latestVersion.
  const versions = await db
    .select({
      id: contractTemplateVersions.id,
      templateId: contractTemplateVersions.templateId,
      orgId: contractTemplateVersions.orgId,
      partnerId: contractTemplateVersions.partnerId,
      versionNumber: contractTemplateVersions.versionNumber,
      status: contractTemplateVersions.status,
      sourceType: contractTemplateVersions.sourceType,
      bodyHtml: contractTemplateVersions.bodyHtml,
      mime: contractTemplateVersions.mime,
      byteSize: contractTemplateVersions.byteSize,
      sha256: contractTemplateVersions.sha256,
      declaredVariables: contractTemplateVersions.declaredVariables,
      publishedAt: contractTemplateVersions.publishedAt,
      createdBy: contractTemplateVersions.createdBy,
      createdAt: contractTemplateVersions.createdAt,
    })
    .from(contractTemplateVersions)
    .where(inArray(contractTemplateVersions.templateId, ids))
    .orderBy(desc(contractTemplateVersions.versionNumber));
  const latestByTemplate = new Map<string, VersionSummary>();
  const publishedByTemplate = new Map<string, PublishedVersionSummary>();
  for (const v of versions) {
    if (!latestByTemplate.has(v.templateId)) latestByTemplate.set(v.templateId, v);
    if (v.status === 'published' && !publishedByTemplate.has(v.templateId)) {
      const { bodyHtml: _bodyHtml, ...summary } = v;
      publishedByTemplate.set(v.templateId, summary);
    }
  }

  return templates.map((t) => ({
    ...t,
    latestVersion: latestByTemplate.get(t.id) ?? null,
    latestPublishedVersion: publishedByTemplate.get(t.id) ?? null,
  }));
}

/**
 * Single-template detail fetch with all of its versions (newest first) — the
 * routes need this for `GET /:id`; not part of the original service
 * signature list, added here (not exported by the branch this task started
 * from) since there is no other way for a thin route handler to serve that
 * endpoint without reaching into the DB directly.
 */
export async function getTemplate(auth: AuthContext, id: string): Promise<TemplateRow & { versions: VersionRow[] }> {
  const template = await getTemplateOr404(id);
  assertTemplateReadAccess(auth, template);
  const versions = await db
    .select()
    .from(contractTemplateVersions)
    .where(eq(contractTemplateVersions.templateId, id))
    .orderBy(desc(contractTemplateVersions.versionNumber));
  return { ...template, versions };
}

/** Single-version detail fetch, gated the same way as getTemplate. Added for the same reason. */
export async function getTemplateVersion(auth: AuthContext, templateId: string, versionId: string): Promise<VersionRow> {
  const template = await getTemplateOr404(templateId);
  assertTemplateReadAccess(auth, template);
  return getVersionOr404(versionId, templateId);
}

export async function createTemplate(auth: AuthContext, input: CreateContractTemplateInput): Promise<TemplateRow> {
  let orgId: string | null;
  let partnerId: string | null;

  if (input.ownerScope === 'partner') {
    if (!auth.partnerId) {
      throw new ContractTemplateServiceError('Partner-wide templates require partner scope', 403, 'PARTNER_SCOPE_REQUIRED');
    }
    if (!canManagePartnerWidePolicies(auth)) throw new PartnerWideWriteDeniedError();
    orgId = null;
    partnerId = auth.partnerId;
  } else {
    // createContractTemplateSchema's superRefine guarantees orgId is present
    // whenever ownerScope === 'organization' — the runtime check here is
    // defense-in-depth against a caller that bypassed the schema.
    if (!input.orgId) {
      throw new ContractTemplateServiceError('orgId is required for an organization-owned template', 400, 'VALIDATION_ERROR');
    }
    if (!auth.canAccessOrg(input.orgId)) {
      throw new ContractTemplateServiceError('Organization access denied', 403, 'ORG_DENIED');
    }
    orgId = input.orgId;
    partnerId = null;
  }

  const [row] = await db
    .insert(contractTemplates)
    .values({
      orgId,
      partnerId,
      name: input.name,
      description: input.description ?? null,
      createdBy: auth.user.id,
    })
    .returning();
  if (!row) throw new ContractTemplateServiceError('Failed to create contract template', 500, 'TEMPLATE_CREATE_FAILED');
  return row;
}

export async function updateTemplate(auth: AuthContext, id: string, input: UpdateContractTemplateInput): Promise<TemplateRow> {
  const template = await getTemplateOr404(id);
  assertTemplateWriteAccess(auth, template);

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (input.name !== undefined) updates.name = input.name;
  if (input.description !== undefined) updates.description = input.description;

  const [updated] = await db.update(contractTemplates).set(updates).where(eq(contractTemplates.id, id)).returning();
  if (!updated) throw new ContractTemplateServiceError('Failed to update contract template', 500, 'TEMPLATE_UPDATE_FAILED');
  return updated;
}

/**
 * Archive only — delete is deliberately not exposed. Archiving blocks NEW
 * attachments (createDraftVersion/createUploadedVersion reject once a
 * template is archived) but leaves existing published versions, and any
 * contract document already pinned to one, fully renderable.
 */
export async function archiveTemplate(auth: AuthContext, id: string): Promise<void> {
  const template = await getTemplateOr404(id);
  assertTemplateWriteAccess(auth, template);
  await db.update(contractTemplates).set({ status: 'archived', updatedAt: new Date() }).where(eq(contractTemplates.id, id));
}

/** The way back from archiveTemplate, under the same write rule. The update itself
 *  asks for the archived status, so of two restores at once only one succeeds. */
export async function restoreTemplate(auth: AuthContext, id: string): Promise<void> {
  const template = await getTemplateOr404(id);
  assertTemplateWriteAccess(auth, template);
  const [restored] = await db
    .update(contractTemplates)
    .set({ status: 'active', updatedAt: new Date() })
    .where(and(eq(contractTemplates.id, id), eq(contractTemplates.status, 'archived')))
    .returning({ id: contractTemplates.id });
  if (!restored) throw new ContractTemplateServiceError('Contract template is not archived', 409, 'TEMPLATE_NOT_ARCHIVED');
}

/** Spec §6 reciprocal link: what this agreement template is actually used by.
 *
 *  `quoteCount` — DISTINCT quotes carrying a `contract` block pinned to ANY
 *  version of this template. A contract block has no FK: its pin lives in the
 *  jsonb `quote_blocks.content` as `{templateId, templateVersionId}` (the shape
 *  contractTemplateRender.ts parses), so the match is a jsonb text extraction
 *  against this template's version ids. Going through the version table rather
 *  than content->>'templateId' is what makes it "any version", and
 *  count(distinct quote_id) is what stops a quote with two blocks on two
 *  versions of the same template from being counted twice.
 *
 *  `signedCount` — contract_documents rows stamped with this template.
 *
 *  Runs under the request's ambient withDbAccessContext (a plain route-handler
 *  path — never escalate here). Both aggregates carry the caller's org
 *  condition, so a partner-wide template reports only the orgs this caller can
 *  read, and the 404 above fires first so the counts are never an existence
 *  oracle for an invisible template. */
export async function getTemplateUsage(auth: AuthContext, templateId: string): Promise<TemplateUsage> {
  const template = await getTemplateOr404(templateId);
  assertTemplateReadAccess(auth, template);

  const quoteConds: SQL[] = [
    eq(quoteBlocks.blockType, 'contract'),
    // `->>` yields text, so the subquery casts id::text — comparing text to
    // uuid raises 42883.
    sql`${quoteBlocks.content}->>'templateVersionId' IN (SELECT id::text FROM contract_template_versions WHERE template_id = ${templateId})`,
  ];
  const quoteOrgCond = auth.orgCondition(quoteBlocks.orgId);
  if (quoteOrgCond) quoteConds.push(quoteOrgCond);

  const docConds: SQL[] = [eq(contractDocuments.templateId, templateId)];
  const docOrgCond = auth.orgCondition(contractDocuments.orgId);
  if (docOrgCond) docConds.push(docOrgCond);

  const [quoteRow] = await db
    .select({ n: sql<number>`count(distinct ${quoteBlocks.quoteId})::int` })
    .from(quoteBlocks)
    .where(and(...quoteConds));
  const [docRow] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(contractDocuments)
    .where(and(...docConds));

  return { quoteCount: quoteRow?.n ?? 0, signedCount: docRow?.n ?? 0 };
}

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

export async function createDraftVersion(
  auth: AuthContext,
  templateId: string,
  input: { bodyHtml: string }
): Promise<VersionRow & { warnings: RichTextStripWarning[] }> {
  const template = await getTemplateOr404(templateId);
  assertTemplateWriteAccess(auth, template);
  if (template.status === 'archived') {
    throw new ContractTemplateServiceError('Cannot add a version to an archived template', 409, 'TEMPLATE_ARCHIVED');
  }

  const versionNumber = await nextVersionNumber(templateId);
  // Authored version bodies must pass through the shared rich-text sanitizer
  // before persisting — same subset enforced on quote rich_text blocks. The
  // reporting variant additionally names anything the subset discarded, so the
  // author is told rather than left to discover the loss later (issue #3520).
  const report = sanitizeRichTextHtmlWithReport(input.bodyHtml);
  const bodyHtml = report.html;
  const warning = richTextStripWarning('bodyHtml', report);
  const warnings = warning ? [warning] : [];

  const [row] = await db
    .insert(contractTemplateVersions)
    .values({
      templateId,
      orgId: template.orgId,
      partnerId: template.partnerId,
      versionNumber,
      status: 'draft',
      sourceType: 'authored',
      bodyHtml,
      declaredVariables: [],
      createdBy: auth.user.id,
    })
    .returning();
  if (!row) throw new ContractTemplateServiceError('Failed to create draft version', 500, 'VERSION_CREATE_FAILED');
  if (warnings.length > 0) {
    console.warn('[contractTemplateService] createDraftVersion removed unsupported markup', {
      templateId,
      versionId: row.id,
      removedTags: report.removedTags,
    });
  }
  return { ...row, warnings };
}

export async function createUploadedVersion(
  auth: AuthContext,
  templateId: string,
  file: { data: Buffer; mime: string }
): Promise<VersionRow> {
  const template = await getTemplateOr404(templateId);
  assertTemplateWriteAccess(auth, template);
  if (template.status === 'archived') {
    throw new ContractTemplateServiceError('Cannot add a version to an archived template', 409, 'TEMPLATE_ARCHIVED');
  }
  if (file.data.length > MAX_UPLOAD_BYTES) {
    throw new ContractTemplateServiceError('File exceeds the 10MB upload limit', 400, 'FILE_TOO_LARGE');
  }
  if (file.data.subarray(0, 5).toString('latin1') !== PDF_MAGIC) {
    throw new ContractTemplateServiceError('File is not a valid PDF', 400, 'INVALID_FILE');
  }
  // Magic bytes only prove the file STARTS like a PDF. An encrypted or otherwise
  // pdf-lib-unloadable PDF passes that check but then throws EncryptedPDFError
  // (or a parse error) later at merge/snapshot time — a permanent 500 on every
  // quote PDF and a silently-skipped customer email. Reject it at upload instead,
  // when a tech can still fix the file. pdf-lib refuses encrypted docs by default
  // (no ignoreEncryption), which is exactly what we want.
  try {
    await loadPdfDocument(file.data);
  } catch (err) {
    if (err instanceof PdfLoadLimitError) {
      throw new ContractTemplateServiceError(`File expands too far to read — its compressed contents inflate past the ${MAX_PDF_LOAD_DECODED_BYTES / (1024 * 1024)}MB limit`, 400, 'FILE_TOO_LARGE');
    }
    // Detect encryption by class OR message: pdf-lib's EncryptedPDFError message
    // always contains "encrypted", and a message check survives the ESM/CJS
    // dual-package hazard that can make `instanceof` fail across module copies.
    const isEncrypted = err instanceof EncryptedPDFError || (err instanceof Error && /encrypted/i.test(err.message));
    if (isEncrypted) {
      throw new ContractTemplateServiceError('Encrypted PDFs are not supported — upload an unencrypted PDF', 400, 'ENCRYPTED_FILE');
    }
    throw new ContractTemplateServiceError('File is not a readable PDF', 400, 'INVALID_FILE');
  }

  const versionNumber = await nextVersionNumber(templateId);
  const [row] = await db
    .insert(contractTemplateVersions)
    .values({
      templateId,
      orgId: template.orgId,
      partnerId: template.partnerId,
      versionNumber,
      status: 'draft',
      sourceType: 'uploaded',
      fileData: file.data,
      mime: file.mime,
      byteSize: file.data.length,
      declaredVariables: [],
      createdBy: auth.user.id,
    })
    .returning();
  if (!row) throw new ContractTemplateServiceError('Failed to create uploaded version', 500, 'VERSION_CREATE_FAILED');
  return row;
}

/**
 * Publish a draft version: computes sha256 over its content (body_html for
 * authored, file_data for uploaded), scans `{{ var }}` tokens out of an
 * authored body into declared_variables (kind 'auto' when the name is in
 * AUTO_CONTRACT_VARIABLES, else 'manual' — uploaded PDFs are opaque binary
 * and are never scanned), and stamps published_at.
 *
 * Published versions are immutable: publishing an already-published version
 * throws 409 VERSION_IMMUTABLE rather than recomputing/overwriting it.
 */
export async function publishVersion(auth: AuthContext, templateId: string, versionId: string): Promise<VersionRow> {
  const template = await getTemplateOr404(templateId);
  assertTemplateWriteAccess(auth, template);
  const version = await getVersionOr404(versionId, templateId);

  if (version.status === 'published') {
    throw new ContractTemplateServiceError('Published versions are immutable', 409, 'VERSION_IMMUTABLE');
  }

  let sha256: string;
  let declaredVariables: ContractVariable[];
  if (version.sourceType === 'authored') {
    const body = version.bodyHtml ?? '';
    sha256 = createHash('sha256').update(body, 'utf8').digest('hex');
    declaredVariables = scanDeclaredVariables(body);
  } else {
    if (!version.fileData) {
      throw new ContractTemplateServiceError('Uploaded version has no file content', 500, 'VERSION_MISSING_FILE');
    }
    sha256 = createHash('sha256').update(version.fileData).digest('hex');
    declaredVariables = [];
  }

  const [updated] = await db
    .update(contractTemplateVersions)
    .set({ status: 'published', sha256, declaredVariables, publishedAt: new Date() })
    .where(eq(contractTemplateVersions.id, versionId))
    .returning();
  if (!updated) throw new ContractTemplateServiceError('Failed to publish version', 500, 'VERSION_PUBLISH_FAILED');
  return updated;
}

// ---------------------------------------------------------------------------
// Usability gate for a pinned template version (#8865 W1a) — shared by quote
// contract blocks (quoteService.assertContractBlockValid wraps it) and, from
// W1b on, standalone agreement requests. Kept here, not in quoteService, so
// this file stays a leaf: it must never import quoteTypes.
// ---------------------------------------------------------------------------

export interface TemplateVersionRef {
  templateId: string;
  templateVersionId: string;
}

/** A template version may be pinned into a document for `target` only when the
 *  version is PUBLISHED and belongs to `ref.templateId`, the template exists and
 *  is not archived, and the template is visible to the target org. Reads through
 *  `dbc` so a caller inside a transaction checks against its own snapshot.
 *
 *  Throws ContractTemplateServiceError 422 with:
 *   - VERSION_NOT_PUBLISHED — version missing, belongs to another template, or not 'published'
 *   - TEMPLATE_ARCHIVED     — template missing or archived
 *   - TEMPLATE_NOT_VISIBLE  — org-owned by another org, or partner-wide under another partner */
export async function assertTemplateVersionUsable(
  ref: TemplateVersionRef,
  target: { orgId: string; partnerId: string },
  dbc: Pick<typeof db, 'select'> = db,
): Promise<void> {
  const [version] = await dbc.select({
    templateId: contractTemplateVersions.templateId,
    status: contractTemplateVersions.status,
  }).from(contractTemplateVersions).where(eq(contractTemplateVersions.id, ref.templateVersionId)).limit(1);
  if (!version || version.templateId !== ref.templateId || version.status !== 'published') {
    throw new ContractTemplateServiceError('Contract template version is not published', 422, 'VERSION_NOT_PUBLISHED');
  }
  const [template] = await dbc.select({
    status: contractTemplates.status,
    orgId: contractTemplates.orgId,
    partnerId: contractTemplates.partnerId,
  }).from(contractTemplates).where(eq(contractTemplates.id, ref.templateId)).limit(1);
  if (!template || template.status === 'archived') {
    throw new ContractTemplateServiceError('Contract template is archived or no longer exists', 422, 'TEMPLATE_ARCHIVED');
  }
  // XOR ownership (contract_templates_one_owner_chk): org-owned templates are
  // visible only to that org; partner-wide templates (orgId NULL) are visible
  // to every org of that partner.
  const visible = template.orgId !== null ? template.orgId === target.orgId : template.partnerId === target.partnerId;
  if (!visible) {
    throw new ContractTemplateServiceError('Contract template is not visible to this organization', 422, 'TEMPLATE_NOT_VISIBLE');
  }
}
