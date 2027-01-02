import type { Pax8OrderStatus, Pax8SubmitState } from '@breeze/shared';
import { runOutsideDbContext, type Database } from '../db';
import { Pax8IntegrationGenerationChangedError } from './pax8SyncService';
import type { Pax8OrderLineRow, Pax8OrderRow } from './pax8OrderService';
import { Pax8OrderError } from './pax8OrderService';
import {
  Pax8ApiError,
  type Pax8Client,
  type Pax8CreateOrderInput,
  type Pax8OrderRecord,
  type Pax8OrderResult,
  type Pax8SubscriptionRecord,
} from './pax8Client';
import type { SubmittableStatus } from './pax8OrderTypes';
import type { Pax8IntegrationGeneration } from './actionIntents/pax8OrderDigest';
import { recordExecution } from './pax8OrderObservability';
import { pax8OrderSubmitRepository } from './pax8OrderSubmitRepository';

export const PAX8_SUBMIT_REFUSAL_CODES = [
  'PREVIEW_MISMATCH', 'PRICE_CHANGED', 'COMMITMENT_CHANGED', 'COST_UNKNOWN',
  'COMMITMENT_AMBIGUOUS', 'TOO_MANY_LINES', 'NOT_PENDING', 'COMPANY_UNRESOLVED',
  'TERM_UNKNOWN', 'QUANTITY_UNKNOWN', 'SUBSCRIPTION_NOT_FOUND', 'PRODUCT_UNKNOWN',
  'CONTRACT_LINE_MISSING', 'CLAIM_LOST', 'INTEGRATION_UNAVAILABLE', 'BASELINE_NOT_CAPTURED',
  'INTEGRATION_CHANGED', 'PREFLIGHT_FAILED', 'RESTAGE_REQUIRED', 'CONTRACT_LINE_CHANGED',
  'SUBMIT_RUNNING', 'CONFLICT',
] as const;
export type Pax8SubmitRefusalCode = (typeof PAX8_SUBMIT_REFUSAL_CODES)[number];
export type UnsentRefusalCode = Extract<Pax8SubmitRefusalCode, 'INTEGRATION_CHANGED' | 'PREFLIGHT_FAILED'>;
export interface LoadedBundle { order: Pax8OrderRow; lines: Pax8OrderLineRow[] }
export interface ClaimedBundle extends LoadedBundle {
  /** Opaque credential generation, without encrypted credentials. */
  integrationGeneration: Pax8IntegrationGeneration;
  preClaimStatus: SubmittableStatus;
}
export type VerifyClaim = (bundle: ClaimedBundle, database: Pick<Database, 'select'>) => Promise<
  { ok: true } | { ok: false; code: 'PREVIEW_MISMATCH'; message: string }
>;
export type SubmitMode = { kind: 'rest' } | { kind: 'ai'; verifyClaim: VerifyClaim };
export interface SubmitOrderInput {
  partnerId: string; orderId: string; actorUserId: string; mode: SubmitMode;
}

export interface SubmitLineOutcome {
  lineId: string;
  submitState: 'succeeded' | 'failed' | 'needs_reconcile';
  error: string | null;
  resultSubscriptionId: string | null;
}

export interface BillingConflict { lineId: string; reason: string }
interface OrderResult {
  orderId: string; status: Pax8OrderStatus;
  lines: Array<{ lineId: string; submitState: Pax8SubmitState; error: string | null }>;
  billingConflicts: BillingConflict[];
}
export type SubmitResult =
  | (OrderResult & { kind: 'refused'; refusalCode: UnsentRefusalCode; error: string })
  | (OrderResult & { kind: 'executed' });
export interface ReconcileResult {
  status: Pax8OrderStatus; lines: OrderResult['lines']; billingConflicts: BillingConflict[];
  resolved: number; stillUnknown: number;
}
export interface Pax8OrderSubmitRepository {
  loadResolvedOrder(input: { partnerId: string; orderId: string }): Promise<LoadedBundle>;
  claimOrder(input: SubmitOrderInput): Promise<ClaimedBundle>;
  createClient(bundle: LoadedBundle | ClaimedBundle): Promise<Pax8Client>;
  claimLines(bundle: ClaimedBundle): Promise<void>;
  reopenUnsentOrder(bundle: ClaimedBundle, error: string, refusalCode: UnsentRefusalCode): Promise<Extract<SubmitResult, {kind: 'refused'}>>;
  persistPreflightFailure(bundle: ClaimedBundle, errorBody: string): Promise<SubmitResult>;
  persistSubmitResults(bundle: ClaimedBundle, outcomes: SubmitLineOutcome[], pax8OrderId: string | null): Promise<SubmitResult>;
  loadReconcileOrder(input: { partnerId: string; orderId: string }): Promise<LoadedBundle>;
  resetUnsentOrder(bundle: LoadedBundle): Promise<ReconcileResult>;
  persistReconcileResults(bundle: LoadedBundle, outcomes: SubmitLineOutcome[], pax8OrderId: string | null): Promise<ReconcileResult>;
}

/** Optional evidence lets adapters distinguish a vendor dry run from a local no-op. */
export type PreflightResult =
  | { ok: true; sentToPax8?: boolean; reason?: 'NO_NEW_SUBSCRIPTIONS' }
  | { ok: false; errorBody: string; cause?: unknown };

interface ServiceDeps {
  repository: Pax8OrderSubmitRepository;
  runOutsideDbContext: typeof runOutsideDbContext;
}

function numberQuantity(value: string | null): number {
  const quantity = Number(value);
  if (!Number.isFinite(quantity)) {
    throw new Pax8OrderError('A Pax8 order line has an invalid quantity.', 422);
  }
  return quantity;
}

function newSubscriptionLines(bundle: LoadedBundle): Pax8OrderLineRow[] {
  return bundle.lines.filter((line) => line.action === 'new_subscription');
}

function buildCreateOrderInput(bundle: LoadedBundle): Pax8CreateOrderInput | null {
  const lines = newSubscriptionLines(bundle);
  if (lines.length === 0) return null;
  if (!bundle.order.pax8CompanyId) {
    throw new Pax8OrderError('Map this organization to a Pax8 company before ordering.', 422);
  }
  return {
    companyId: bundle.order.pax8CompanyId,
    lineItems: lines.map((line) => {
      if (!line.pax8ProductId || !line.billingTerm || line.quantity === null) {
        throw new Pax8OrderError('A new Pax8 subscription line is incomplete.', 422);
      }
      if (!Array.isArray(line.provisioningDetails)) {
        throw new Pax8OrderError('A new Pax8 subscription line has invalid provisioning details.', 422);
      }
      const provisioningDetails = line.provisioningDetails as Array<{ key: string; values: string[] }>;
      return {
        lineItemNumber: line.sortOrder + 1,
        productId: line.pax8ProductId,
        quantity: numberQuantity(line.quantity),
        billingTerm: line.billingTerm,
        ...(line.commitmentTermId ? { commitmentTermId: line.commitmentTermId } : {}),
        ...(provisioningDetails.length > 0
          ? { provisioningDetails }
          : {}),
      };
    }),
  };
}

function errorText(error: unknown): string {
  if (error instanceof Pax8ApiError) return error.body || error.message;
  return error instanceof Error ? error.message : String(error);
}

function classifyWriteError(error: unknown): Pick<SubmitLineOutcome, 'submitState' | 'error'> {
  if ((error instanceof Pax8ApiError && error.status !== undefined
      && error.status >= 400 && error.status < 500)
    || error instanceof Pax8OrderError) {
    return { submitState: 'failed', error: errorText(error) };
  }
  return { submitState: 'needs_reconcile', error: errorText(error) };
}

function uniqueBijection<TLocal, TRemote>(
  local: TLocal[],
  remote: TRemote[],
  compatible: (local: TLocal, remote: TRemote) => boolean,
): number[] | null {
  if (local.length !== remote.length) return null;
  const assignments: number[][] = [];
  const used = new Set<number>();
  const current: number[] = [];
  const visit = (index: number): void => {
    if (assignments.length > 1) return;
    if (index === local.length) {
      assignments.push([...current]);
      return;
    }
    for (let remoteIndex = 0; remoteIndex < remote.length; remoteIndex += 1) {
      if (used.has(remoteIndex) || !compatible(local[index]!, remote[remoteIndex]!)) continue;
      used.add(remoteIndex);
      current.push(remoteIndex);
      visit(index + 1);
      current.pop();
      used.delete(remoteIndex);
    }
  };
  visit(0);
  return assignments.length === 1 ? assignments[0]! : null;
}

function createResponseAssignment(lines: Pax8OrderLineRow[], result: Pax8OrderResult): number[] | null {
  return uniqueBijection(lines, result.lineItems, (line, item) => {
    if (!item.subscriptionId) return false;
    const numberEvidence = item.lineItemNumber !== null;
    const productEvidence = item.productId !== null;
    if (!numberEvidence && !productEvidence) return false;
    if (numberEvidence && item.lineItemNumber !== line.sortOrder + 1) return false;
    if (productEvidence && item.productId !== line.pax8ProductId) return false;
    return true;
  });
}

async function preflightBundle(
  bundle: LoadedBundle,
  client: Pax8Client,
  outside: typeof runOutsideDbContext,
): Promise<PreflightResult> {
  const createInput = buildCreateOrderInput(bundle);
  if (!createInput) return { ok: true, sentToPax8: false, reason: 'NO_NEW_SUBSCRIPTIONS' };
  try {
    await outside(() => client.createOrder(createInput, { isMock: true }));
    return { ok: true, sentToPax8: true };
  } catch (error) {
    return { ok: false, errorBody: errorText(error), cause: error };
  }
}

async function executeWrites(
  bundle: LoadedBundle,
  client: Pax8Client,
): Promise<{ outcomes: SubmitLineOutcome[]; pax8OrderId: string | null }> {
  const outcomes: SubmitLineOutcome[] = [];
  let pax8OrderId: string | null = null;
  const newLines = newSubscriptionLines(bundle);
  const createInput = buildCreateOrderInput(bundle);

  if (createInput && newLines.length > 0) {
    try {
      const result = await client.createOrder(createInput);
      pax8OrderId = result.pax8OrderId;
      const assignment = createResponseAssignment(newLines, result);
      if (!assignment || !result.pax8OrderId) {
        for (const line of newLines) {
          outcomes.push({
            lineId: line.id,
            submitState: 'needs_reconcile',
            error: 'Pax8 created the order, but its returned line mapping was missing or ambiguous.',
            resultSubscriptionId: null,
          });
        }
      } else {
        for (let index = 0; index < newLines.length; index += 1) {
          outcomes.push({
            lineId: newLines[index]!.id,
            submitState: 'succeeded',
            error: null,
            resultSubscriptionId: result.lineItems[assignment[index]!]!.subscriptionId,
          });
        }
      }
    } catch (error) {
      const classified = classifyWriteError(error);
      for (const line of newLines) {
        outcomes.push({
          lineId: line.id,
          ...classified,
          resultSubscriptionId: null,
        });
      }
    }
  }

  for (const line of bundle.lines) {
    if (line.action === 'new_subscription') continue;
    try {
      if (!line.targetSubscriptionId) {
        throw new Pax8OrderError('A subscription action has no target subscription.', 422);
      }
      if (line.action === 'change_quantity') {
        if (line.quantity === null) throw new Pax8OrderError('A quantity change has no quantity.', 422);
        await client.updateSubscriptionQuantity(line.targetSubscriptionId, numberQuantity(line.quantity));
      } else {
        await client.cancelSubscription(line.targetSubscriptionId, line.cancelDate);
      }
      outcomes.push({
        lineId: line.id,
        submitState: 'succeeded',
        error: null,
        resultSubscriptionId: line.targetSubscriptionId,
      });
    } catch (error) {
      outcomes.push({
        lineId: line.id,
        ...classifyWriteError(error),
        resultSubscriptionId: null,
      });
    }
  }
  return { outcomes, pax8OrderId };
}

function sameQuantity(left: string | null, right: string): boolean {
  return left !== null && Number(left) === Number(right);
}

function reconcileNewBatch(
  bundle: LoadedBundle,
  unknownNewLines: Pax8OrderLineRow[],
  orders: Pax8OrderRecord[],
): { outcomes: SubmitLineOutcome[]; pax8OrderId: string | null } {
  if (unknownNewLines.length === 0) return { outcomes: [], pax8OrderId: null };
  const allNewLines = newSubscriptionLines(bundle);
  const submittedDate = bundle.order.submittedAt?.toISOString().slice(0, 10) ?? null;
  const candidates: Array<{
    order: Pax8OrderRecord;
    subscriptionIds: string[];
  }> = [];
  if (submittedDate) {
    for (const order of orders) {
      if (order.pax8CompanyId !== bundle.order.pax8CompanyId || order.createdDate !== submittedDate) continue;
      if (bundle.order.pax8OrderId && order.pax8OrderId !== bundle.order.pax8OrderId) continue;
      const assignment = uniqueBijection(allNewLines, order.lineItems, (line, item) => {
        if (!item.quantityKnown || !sameQuantity(line.quantity, item.quantity)) return false;
        const numberEvidence = item.lineItemNumber !== null;
        const productEvidence = item.productId !== null;
        if (!numberEvidence && !productEvidence) return false;
        if (numberEvidence && item.lineItemNumber !== line.sortOrder + 1) return false;
        if (productEvidence && item.productId !== line.pax8ProductId) return false;
        return true;
      });
      if (!assignment) continue;
      const subscriptionIds = assignment.map((index) => order.lineItems[index]!.subscriptionId);
      if (subscriptionIds.some((id) => !id)
        || new Set(subscriptionIds).size !== allNewLines.length) continue;
      candidates.push({ order, subscriptionIds: subscriptionIds as string[] });
    }
  }
  if (candidates.length === 1) {
    const candidate = candidates[0]!;
    const localIndex = new Map(allNewLines.map((line, index) => [line.id, index]));
    return {
      outcomes: unknownNewLines.map((line) => {
        const index = localIndex.get(line.id)!;
        return {
          lineId: line.id,
          submitState: 'succeeded',
          error: null,
          resultSubscriptionId: candidate.subscriptionIds[index]!,
        };
      }),
      pax8OrderId: candidate.order.pax8OrderId,
    };
  }
  // Pax8 Order.createdDate is only a date, not a timestamp. Multiple matching
  // same-day orders cannot be safely disambiguated, so human reconcile leaves
  // the line unknown rather than guessing which billable write landed.
  const error = candidates.length === 0
    ? 'No complete, conclusive Pax8 order match was found.'
    : 'Multiple matching same-day Pax8 orders were found.';
  return {
    outcomes: unknownNewLines.map((line) => ({
      lineId: line.id,
      submitState: 'needs_reconcile',
      error,
      resultSubscriptionId: null,
    })),
    pax8OrderId: null,
  };
}

function reconcileSubscriptionLine(
  line: Pax8OrderLineRow,
  pax8CompanyId: string,
  subscriptions: Pax8SubscriptionRecord[],
): SubmitLineOutcome {
  const target = subscriptions.filter((row) =>
    row.pax8SubscriptionId === line.targetSubscriptionId
    && row.pax8CompanyId === pax8CompanyId);
  if (target.length > 1) {
    return { lineId: line.id, submitState: 'needs_reconcile', error: 'Pax8 returned duplicate target subscriptions.', resultSubscriptionId: null };
  }
  if (line.action === 'cancel') {
    const subscription = target[0];
    const terminal = subscription?.status
      ? ['cancelled', 'canceled', 'terminated'].includes(subscription.status.toLowerCase())
      : false;
    const scheduled = !!line.cancelDate && subscription?.endDate === line.cancelDate;
    return terminal || scheduled
      ? { lineId: line.id, submitState: 'succeeded', error: null, resultSubscriptionId: line.targetSubscriptionId }
      : { lineId: line.id, submitState: 'needs_reconcile', error: 'Pax8 cancellation evidence is not conclusive.', resultSubscriptionId: null };
  }
  if (target.length === 1) {
    return target[0]!.quantityKnown && sameQuantity(line.quantity, target[0]!.quantity)
      ? { lineId: line.id, submitState: 'succeeded', error: null, resultSubscriptionId: target[0]!.pax8SubscriptionId }
      : { lineId: line.id, submitState: 'needs_reconcile', error: 'Pax8 quantity evidence is not conclusive.', resultSubscriptionId: null };
  }
  return { lineId: line.id, submitState: 'needs_reconcile', error: 'The target Pax8 subscription was not conclusively found.', resultSubscriptionId: null };
}

export function createPax8OrderSubmitService(deps: ServiceDeps) {
  return {
    async preflightOrder(input: { partnerId: string; orderId: string }): Promise<PreflightResult> {
      const bundle = await deps.repository.loadResolvedOrder(input);
      if (newSubscriptionLines(bundle).length === 0) return { ok: true, sentToPax8: false, reason: 'NO_NEW_SUBSCRIPTIONS' };
      const client = await deps.repository.createClient(bundle);
      return preflightBundle(bundle, client, deps.runOutsideDbContext);
    },

    async submitOrder(input: SubmitOrderInput): Promise<SubmitResult> {
      const bundle = await deps.repository.claimOrder(input);
      const preflightFailure = async (
        error: string,
        refusalCode: 'INTEGRATION_CHANGED' | 'PREFLIGHT_FAILED' = 'PREFLIGHT_FAILED',
      ): Promise<SubmitResult> => {
        // Generation drift is provably unsent for both REST and AI: reopen it.
        if (input.mode.kind === 'rest' && refusalCode !== 'INTEGRATION_CHANGED') return deps.repository.persistPreflightFailure(bundle, error);
        const clipped = error.slice(0, 2048);
        return deps.repository.reopenUnsentOrder(bundle, clipped, refusalCode);
      };
      let client: Pax8Client;
      try {
        client = await deps.repository.createClient(bundle);
      } catch (error) {
        return preflightFailure(errorText(error), error instanceof Pax8IntegrationGenerationChangedError
          ? 'INTEGRATION_CHANGED' : 'PREFLIGHT_FAILED');
      }
      let preflight: PreflightResult;
      try {
        preflight = await preflightBundle(bundle, client, deps.runOutsideDbContext);
      } catch (error) {
        // Payload construction may fail locally before isMock. It is still
        // provably unsent and must follow the AI reopen policy.
        if (input.mode.kind === 'ai') return preflightFailure(errorText(error));
        throw error;
      }
      if (!preflight.ok) {
        return preflightFailure(preflight.errorBody);
      }
      await deps.repository.claimLines(bundle);
      let execution: Awaited<ReturnType<typeof executeWrites>>;
      try {
        execution = await deps.runOutsideDbContext(() => executeWrites(bundle, client));
      } catch (error) {
        if (error instanceof Pax8OrderError) {
          throw new Pax8OrderError(error.message, error.status, { phase: 'execute', cause: error });
        }
        throw error;
      }
      const evidence = { partnerId: bundle.order.partnerId, orderId: bundle.order.id, ...execution };
      recordExecution(evidence);
      try {
        return await deps.repository.persistSubmitResults(bundle, execution.outcomes, execution.pax8OrderId);
      } catch (error) {
        recordExecution(evidence, error);
        if (error instanceof Pax8OrderError) {
          throw new Pax8OrderError(error.message, error.status, { phase: 'persist', cause: error });
        }
        throw error;
      }
    },

    async reconcileOrder(input: { partnerId: string; orderId: string }): Promise<ReconcileResult> {
      const bundle = await deps.repository.loadReconcileOrder(input);
      // A crash can leave a line in_flight before or during the one real Pax8
      // attempt. Both states are ambiguous and require the same read-only human
      // reconciliation path; neither may be re-sent blindly.
      const unknown = bundle.lines.filter((line) =>
        line.submitState === 'in_flight' || line.submitState === 'needs_reconcile');
      if (unknown.length === 0) {
        if (bundle.order.status === 'submitting'
          && bundle.lines.length > 0
          && bundle.lines.every((line) => line.submitState === 'pending')) {
          return deps.repository.resetUnsentOrder(bundle);
        }
        return {
          resolved: 0, stillUnknown: 0, status: bundle.order.status as Pax8OrderStatus,
          lines: bundle.lines.map(line => ({ lineId: line.id, submitState: line.submitState as Pax8SubmitState, error: line.error })),
          billingConflicts: bundle.lines.flatMap(line => line.error?.startsWith('billing_conflict:')
            ? [{ lineId: line.id, reason: line.error.split(':')[1] ?? 'unknown' }] : []),
        };
      }
      if (!bundle.order.pax8CompanyId) {
        throw new Pax8OrderError('Map this organization to a Pax8 company before reconciliation.', 422);
      }
      const client = await deps.repository.createClient(bundle);
      const [orders, subscriptions] = await deps.runOutsideDbContext(() => Promise.all([
        client.listOrders({ companyId: bundle.order.pax8CompanyId! }),
        client.listSubscriptions({ companyId: bundle.order.pax8CompanyId! }),
      ]));
      const unknownNew = unknown.filter((line) => line.action === 'new_subscription');
      const newBatch = reconcileNewBatch(bundle, unknownNew, orders);
      const outcomes = [
        ...newBatch.outcomes,
        ...unknown.filter((line) => line.action !== 'new_subscription')
          .map((line) => reconcileSubscriptionLine(line, bundle.order.pax8CompanyId!, subscriptions)),
      ];
      return deps.repository.persistReconcileResults(bundle, outcomes, newBatch.pax8OrderId);
    },
  };
}

const defaultService = createPax8OrderSubmitService({
  repository: pax8OrderSubmitRepository,
  runOutsideDbContext,
});

export const preflightOrder = defaultService.preflightOrder;
export const submitOrder = defaultService.submitOrder;
export const reconcileOrder = defaultService.reconcileOrder;
