/** Pax8 drafts, verified four-eyes submit and evidence-based reconciliation. */
import type { z } from 'zod';
import { captureException } from './sentry';
import { errorIds } from './pax8OrderObservability';
import { runOutsideDbContext, withDbAccessContext } from '../db';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { mfaGatedToolError } from './aiToolMfaGate';
import { PAX8_DRAFT_ACTIONS, pax8ExpectedLineSchema, pax8SubmitAssertionsSchema, pax8AddLineSchema, pax8UpdateLineSchema, pax8ToolSchemas } from './aiToolSchemasPax8';
import { pax8Clip, pax8DbContext, pax8Error, pax8InputSchema, pax8Integration, pax8NotConnected, pax8Page, pax8Partner } from './aiToolsPax8';
import { addOrderLine, getOrderWithLines, getOrCreateDraftOrder, listPax8Orders, removeOrderLine, updateOrderLine, type Pax8OrderLineRow, type Pax8OrderRow } from './pax8OrderService';
import { previewPax8Order } from './pax8OrderPreview';
import { preflightOrder, submitOrder, reconcileOrder, type Pax8SubmitRefusalCode, type SubmitResult } from './pax8OrderSubmit';
import { pax8OrderDigestMaterial, hashPax8OrderMaterial } from './actionIntents/pax8OrderDigest';
import { isAutomationPrincipal } from '../middleware/principalKind';
import { Pax8ClaimDriftError, Pax8OrderError } from './pax8OrderService';
import { Pax8ApiError } from './pax8Client';
import { auditToolWrite, bounded, jsonError, orgWideWriteDenied, verifiedUserIdOrNull } from './aiToolsSoftwareShared';
const LINE_ASSERTION_CODE = {
  lineId: 'PREVIEW_MISMATCH', action: 'PREVIEW_MISMATCH', pax8ProductId: 'PREVIEW_MISMATCH',
  productName: 'PREVIEW_MISMATCH', quantity: 'PREVIEW_MISMATCH', fromQuantity: 'PREVIEW_MISMATCH',
  billingTerm: 'PREVIEW_MISMATCH', unitCost: 'PRICE_CHANGED', currency: 'PRICE_CHANGED',
  commitmentTerm: 'COMMITMENT_CHANGED', cancellationFeeApplied: 'COMMITMENT_CHANGED',
} satisfies Record<keyof z.infer<typeof pax8ExpectedLineSchema>, Pax8SubmitRefusalCode>;
const BILLING_NEXT_STEP = 'Review billingConflicts and resolve the manual billing quantity with a person; do not re-submit successful vendor writes.';
const TOOL = 'manage_pax8_orders';
const WRITES: ReadonlySet<(typeof PAX8_DRAFT_ACTIONS)[number]> = new Set(
  PAX8_DRAFT_ACTIONS.filter(action => action !== 'list' && action !== 'get' && action !== 'preview'),
);
/** Besides create_draft. What is staged can still be read, changed and removed after a disconnect. */
const NEEDS_CONNECTION: ReadonlySet<string> = new Set(['add_line', 'preview', 'preflight', 'submit', 'reconcile']);
function presentOrder(order: Pax8OrderRow) {
  return { id: order.id, orgId: order.orgId, source: order.source, sourceQuoteId: order.sourceQuoteId, status: order.status,
    pax8CompanyId: order.pax8CompanyId, pax8OrderId: order.pax8OrderId, createdAt: order.createdAt, updatedAt: order.updatedAt,
    submittedAt: order.submittedAt, error: pax8Clip(order.error) };
}
function presentLine(line: Pax8OrderLineRow) {
  return { id: line.id, orderId: line.orderId, action: line.action, pax8ProductId: line.pax8ProductId,
    catalogItemId: line.catalogItemId, billingTerm: line.billingTerm, commitmentTermId: line.commitmentTermId,
    quantity: line.quantity, authorizedBaselineQuantity: line.authorizedBaselineQuantity, targetSubscriptionId: line.targetSubscriptionId,
    cancelDate: line.cancelDate, contractLineId: line.contractLineId, provisioningDetails: line.provisioningDetails,
    sortOrder: line.sortOrder, submitState: line.submitState, error: pax8Clip(line.error) };
}
function audit(auth: AuthContext, partnerId: string, orgId: string, action: string, orderId: string, details = {}, result: 'success' | 'failure' = 'success') {
  auditToolWrite(auth, { orgId, partnerId, action, resourceType: 'pax8_order', resourceId: orderId, result, details: { tool_name: TOOL, ...details } });
}
export function registerPax8OrderTools(aiTools: Map<string, AiTool>): void {
  aiTools.set(TOOL, {
    tier: 1, deviceArgs: [], domain: 'billing', searchHint: 'Pax8 drafts, seat changes, cancellations, preview, submit and reconcile',
    selfManagedDbContext: ['add_line', 'preview', 'preflight', 'submit', 'reconcile'],
    definition: { name: TOOL, description: 'Pax8 orders: list, get, create_draft, add_line, update_line, remove_line, preview, preflight, submit, reconcile. Submit uses preview.submitWith: four-eyes, estimated cost, terminal cancellations. Reconcile unknown writes; never retry them.', input_schema: pax8InputSchema(pax8ToolSchemas.manage_pax8_orders) },
    handler: async (input, auth) => {
      const partner = pax8Partner(auth, input.partnerId); if ('refusal' in partner) return partner.refusal;
      const partnerId = partner.partnerId, action = String(input.action);
      const write = WRITES.has(action as (typeof PAX8_DRAFT_ACTIONS)[number]);
      if (write) {
        const mfa = mfaGatedToolError(TOOL, action, auth); if (mfa) return mfa;
        const denied = orgWideWriteDenied(auth, 'Pax8 orders'); if (denied) return denied;
        if (auth.allowedSiteIds !== undefined) return jsonError('Pax8 orders affect the whole organization', 'ACCESS_DENIED');
      }
      // Preview material includes contract_lines and catalog prices for the whole org.
      if (action === 'preview' && auth.allowedSiteIds !== undefined) return jsonError('Pax8 billing previews require unrestricted organization visibility', 'ACCESS_DENIED');
      const ctx = pax8DbContext(auth, partnerId);
      const connected = () => withDbAccessContext(ctx, () => pax8Integration(partnerId));
      try {
        if (action === 'list') {
          if (typeof input.orgId === 'string' && !auth.canAccessOrg(input.orgId)) return jsonError('Access to organization denied', 'FORBIDDEN');
          const rows = await listPax8Orders({ partnerId, ...(input.orgId ? { orgId: input.orgId as string } : {}), ...(auth.scope === 'partner' ? { accessibleOrgIds: auth.accessibleOrgIds } : {}) });
          return pax8Page(TOOL, input, rows.filter(row => auth.canAccessOrg(row.orgId)).map(presentOrder), 100);
        }
        if (action === 'create_draft') {
          if (typeof input.orgId !== 'string') return jsonError('orgId is required', 'VALIDATION_ERROR');
          if (!auth.canAccessOrg(input.orgId)) return jsonError('Access to organization denied', 'FORBIDDEN');
          if (!await connected()) return pax8NotConnected();
          const order = await getOrCreateDraftOrder({ partnerId, orgId: input.orgId, actorUserId: await verifiedUserIdOrNull(auth) });
          audit(auth, partnerId, order.orgId, 'pax8.order.create', order.id);
          return bounded({ data: presentOrder(order) });
        }
        if (typeof input.orderId !== 'string') return jsonError('orderId is required', 'VALIDATION_ERROR');
        const orderId = input.orderId;
        const bundle = await withDbAccessContext(ctx, () => getOrderWithLines({ partnerId, orderId }));
        if (!auth.canAccessOrg(bundle.order.orgId)) return jsonError('Access to organization denied', 'FORBIDDEN');
        if (action === 'get') return bounded({ data: { order: presentOrder(bundle.order), lines: bundle.lines.map(presentLine) } });
        if (NEEDS_CONNECTION.has(action) && !await connected()) return pax8NotConnected();
        if (action === 'preview') return bounded(await runOutsideDbContext(() => previewPax8Order({ partnerId, orderId })));
        if (action === 'reconcile') {
          try {
            const result = await runOutsideDbContext(() => reconcileOrder({ partnerId, orderId }));
            audit(auth, partnerId, bundle.order.orgId, 'pax8.order.reconcile', orderId,
              { ...result, lines: result.lines?.map(line => ({ lineId: line.lineId, submitState: line.submitState })) },
              result.status === 'completed' && result.billingConflicts.length === 0 ? 'success' : 'failure');
            return bounded({ ...result, ...(result.billingConflicts.length ? { nextStep: BILLING_NEXT_STEP } : {}) });
          } catch (error) {
            audit(auth, partnerId, bundle.order.orgId, 'pax8.order.reconcile', orderId,
              { error: error instanceof Error ? error.constructor.name : typeof error }, 'failure');
            throw error;
          }
        }
        if (action === 'submit') {
          if (isAutomationPrincipal(auth)) return jsonError('A person must request Pax8 order submission', 'AGENT_HUMAN_ONLY');
          if (bundle.lines.length > 20) return jsonError('AI submission supports at most 20 lines', 'TOO_MANY_LINES');
          const parsed = pax8SubmitAssertionsSchema.safeParse({ previewDigest: input.previewDigest, expectedCompany: input.expectedCompany, expectedLines: input.expectedLines });
          if (!parsed.success) return jsonError('Copy previewDigest, expectedCompany and expectedLines from preview.submitWith', 'VALIDATION_ERROR');
          const expected = parsed.data;
          // Fresh product-id-only reads for every product (including change and cancel
          // dependencies). Preview never preflights or writes through loadResolvedOrder.
          const live = await runOutsideDbContext(() => previewPax8Order({ partnerId, orderId }));
          if (live.blocked.length) return bounded({ error: 'The order cannot be submitted by AI; review its preview', code: live.blocked[0]!.code, blocked: live.blocked });
          const refuse = (code: Pax8SubmitRefusalCode, message: string) => jsonError(message, code);
          if (expected.expectedLines.length !== live.lines.length) return refuse('PREVIEW_MISMATCH', 'The approved line set changed');
          const actualById = new Map(live.lines.map(line => [line.lineId, line]));
          if (new Set(expected.expectedLines.map(line => line.lineId)).size !== live.lines.length) return refuse('PREVIEW_MISMATCH', 'The approved line set is not unique');
          for (const line of expected.expectedLines) {
            const actual = actualById.get(line.lineId);
            if (!actual) return refuse('PREVIEW_MISMATCH', 'An approved order line is unavailable');
            for (const key of Object.keys(LINE_ASSERTION_CODE) as Array<keyof typeof LINE_ASSERTION_CODE>) {
              if (line[key] !== actual[key]) return refuse(LINE_ASSERTION_CODE[key], `The approved ${key} changed; nothing was sent; preview and approve again`);
            }
            if ((actual.action === 'cancel' && actual.allowForEarlyCancellation !== true)
              || (actual.action === 'change_quantity' && Number(actual.quantity) > Number(actual.fromQuantity) && actual.allowForQuantityIncrease !== true)
              || (actual.action === 'change_quantity' && Number(actual.quantity) < Number(actual.fromQuantity) && actual.allowForQuantityDecrease !== true)) {
              return refuse('COMMITMENT_CHANGED', 'The current Pax8 commitment no longer permits this action');
            }
          }
          if (expected.expectedCompany.pax8CompanyId !== live.company?.pax8CompanyId || expected.expectedCompany.name !== live.company?.name
            || expected.previewDigest !== live.previewDigest) return refuse('PREVIEW_MISMATCH', 'The approved company or local order inputs changed');
          let result: SubmitResult;
          try {
            result = await runOutsideDbContext(() => submitOrder({
            partnerId, orderId, actorUserId: auth.user.id, mode: { kind: 'ai',
            verifyClaim: async (_claimed, database) => {
              const material = await pax8OrderDigestMaterial(database, orderId);
              if (!material || hashPax8OrderMaterial(material) !== expected.previewDigest) {
                return { ok: false, code: 'PREVIEW_MISMATCH', message: 'The order changed before its claim; nothing was sent; preview and approve again.' };
              }
              return { ok: true };
            }, },
          }));
          } catch (error) {
            audit(auth, partnerId, bundle.order.orgId, 'pax8.order.submit', orderId,
              { error: error instanceof Error ? error.constructor.name : typeof error }, 'failure');
            throw error;
          }
          audit(auth, partnerId, bundle.order.orgId, 'pax8.order.submit', orderId,
            { status: result.status, ...(result.kind === 'refused' ? { refusalCode: result.refusalCode } : {}), billingConflicts: result.billingConflicts,
              lines: result.lines.map(line => ({ lineId: line.lineId, submitState: line.submitState })) },
            result.status === 'completed' && result.billingConflicts.length === 0 ? 'success' : 'failure');
          if (result.kind === 'refused') return bounded({ error: pax8Clip(result.error), code: result.refusalCode,
            nextStep: 'nothing was sent; preview and approve again.',
            result: { ...result, error: pax8Clip(result.error), lines: result.lines.map(line => ({ ...line, error: pax8Clip(line.error) })) } });
          return bounded({ ...result, lines: result.lines.map(line => ({ ...line, error: pax8Clip(line.error) })),
            ...(result.billingConflicts.length ? { nextStep: BILLING_NEXT_STEP }
              : result.lines.some(line => line.submitState === 'needs_reconcile') ? { nextStep: 'Use reconcile to inspect vendor evidence; never retry an unknown write.' } : {}) });
        }
        if (action === 'preflight') {
          try {
            const result = await runOutsideDbContext(() => preflightOrder({ partnerId, orderId }));
            if (!result.ok) throw result.cause ?? new Error(result.errorBody);
            const response = result.sentToPax8 === false
              ? { ok: true, sentToPax8: false, reason: result.reason }
              : { ok: true, sentToPax8: true };
            audit(auth, partnerId, bundle.order.orgId, 'pax8.order.preflight', orderId, response);
            return bounded(response);
          } catch (error) {
            audit(auth, partnerId, bundle.order.orgId, 'pax8.order.preflight', orderId,
              { ok: false, error: error instanceof Error ? error.constructor.name : typeof error }, 'failure');
            if (error instanceof Pax8ApiError && error.status !== undefined && error.status >= 400 && error.status < 500) {
              return jsonError(pax8Clip(error.body || error.message) ?? 'Pax8 preflight failed', 'PREFLIGHT_FAILED');
            }
            throw error;
          }
        }
        if (action === 'add_line') {
          const parsed = pax8AddLineSchema.safeParse(input.line);
          if (!parsed.success) return jsonError(parsed.error.issues[0]?.message ?? 'Invalid line', 'VALIDATION_ERROR');
          const line = await runOutsideDbContext(() => addOrderLine({ partnerId, orderId, ...parsed.data }));
          audit(auth, partnerId, bundle.order.orgId, 'pax8.order.line.create', orderId, { lineId: line.id, lineAction: line.action });
          return bounded({ data: presentLine(line) });
        }
        if (typeof input.lineId !== 'string') return jsonError('lineId is required', 'VALIDATION_ERROR');
        const lineId = input.lineId;
        if (action === 'update_line') {
          const parsed = pax8UpdateLineSchema.safeParse(input.patch);
          if (!parsed.success) return jsonError(parsed.error.issues[0]?.message ?? 'Invalid patch', 'VALIDATION_ERROR');
          const line = await updateOrderLine({ partnerId, orderId, lineId, ...parsed.data });
          audit(auth, partnerId, bundle.order.orgId, 'pax8.order.line.update', orderId, { lineId });
          return bounded({ data: presentLine(line) });
        }
        if (action === 'remove_line') {
          const result = await removeOrderLine({ partnerId, orderId, lineId });
          if (!result.removed) return jsonError('Pax8 order line not found', 'NOT_FOUND');
          audit(auth, partnerId, bundle.order.orgId, 'pax8.order.line.delete', orderId, { lineId });
          return bounded(result);
        }
        return jsonError('Unknown Pax8 order action', 'VALIDATION_ERROR');
      } catch (error) {
        if (error instanceof Pax8ClaimDriftError) return bounded({ error: pax8Clip(error.message), code: error.code, nextStep: 'nothing was sent; preview and approve again.' });
        if (error instanceof Pax8OrderError) {
          if (error.phase !== 'claim') captureException(error, undefined, { errorId: errorIds.PAX8_PERSIST_FAILED });
          if (error.status === 409) return bounded({ error: pax8Clip(error.message), code: error.code ?? 'CONFLICT',
            nextStep: error.phase === 'claim' ? 'nothing was sent; preview and approve again.' : 'Inspect the order and reconcile any unknown write; never retry blindly.' });
        }
        return pax8Error(TOOL, error);
      }
    },
  });
}
