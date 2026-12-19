import { flowDocumentV1Schema, flowDocumentV2InputSchema, type FlowDocumentV1 } from '../../validators/flows';
import type { FlowFormDocument } from './types';

/**
 * A stored v1 document that fails the schema is not a document; the form and the
 * recognizer treat it as absent. `safeParse` also fills step defaults
 * (`approval`, `onFailure`, `timeoutSec`, `forEach.as`, ...), so two documents
 * that differ only in omitted defaults normalize to the same value.
 */
export function normalizeFlowDocument(doc: unknown): FlowDocumentV1 | null {
  const parsed = flowDocumentV1Schema.safeParse(doc);
  return parsed.success ? parsed.data : null;
}

/**
 * The version 2 document closest to a v1 one (#13824 B2b): the same trigger
 * as a one-item list (none for `manual`), a quiet period of 0 (a v1 flow runs
 * every occurrence) and the same steps. The trigger carries no id: a v1
 * trigger has none to keep, and the server mints one on save
 * (`services/flows/triggerIds.ts`), so the runtime's read-only v1 id is never
 * written into a document.
 *
 * Saved, it does not behave exactly like the v1 document. In the API, a v2
 * trigger has an id, so:
 * - an event trigger is held to the per-flow event run limit, 60 event runs
 *   per flow per organization per minute, counted in Redis
 *   (`services/flows/eventTrigger.ts` matchedTrigger and the
 *   takeFlowEventRunSlot call; `quietPeriod.ts` EVENT_RUNS_PER_MINUTE). A v1
 *   flow skips the limit;
 * - "Run now" becomes available whatever the trigger, where a v1 flow runs on
 *   demand only when its trigger is `manual` (`services/flows/runService.ts`
 *   startManualRun);
 * - runs record the new trigger id, so per-trigger run history starts afresh.
 * The quiet period of 0 holds no device, as in v1.
 */
export function flowDocumentV1AsFormDocument(doc: FlowDocumentV1): FlowFormDocument {
  const { version: _version, trigger, ...rest } = doc;
  let triggers: FlowFormDocument['triggers'];
  switch (trigger.type) {
    case 'schedule': triggers = [{ kind: 'schedule', cron: trigger.cron, timezone: trigger.timezone }]; break;
    case 'event': triggers = [{ kind: 'event', eventType: trigger.event, filter: { ...trigger.filter } }]; break;
    case 'webhook': triggers = [{ kind: 'webhook', auth: trigger.auth, ...(trigger.orgResolver ? { orgResolver: trigger.orgResolver } : {}) }]; break;
    case 'manual': triggers = []; break;
  }
  return { version: 2, ...rest, triggers, quietPeriodMinutes: 0 };
}

/**
 * A stored document of either version in the form's terms, defaults filled:
 * a v2 document as sent (trigger ids optional), a v1 document as the closest
 * v2 document (`flowDocumentV1AsFormDocument`, which says what differs once
 * it is saved). Null when it is neither.
 */
export function normalizeFormDocument(doc: unknown): FlowFormDocument | null {
  const v1 = flowDocumentV1Schema.safeParse(doc);
  if (v1.success) return flowDocumentV1AsFormDocument(v1.data);
  const v2 = flowDocumentV2InputSchema.safeParse(doc);
  return v2.success ? v2.data : null;
}

/**
 * `normalizeFlowDocument` for either document version, each in its own shape.
 * A v2 document may hold a trigger without an id (one the form added, before
 * the server minted its id).
 */
function normalizeAnyFlowDocument(doc: unknown): FlowDocumentV1 | FlowFormDocument | null {
  const v1 = flowDocumentV1Schema.safeParse(doc);
  if (v1.success) return v1.data;
  const v2 = flowDocumentV2InputSchema.safeParse(doc);
  return v2.success ? v2.data : null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Deep equality for JSON values: plain objects compare key-order-insensitively
 * (a key whose value is `undefined` counts as absent), arrays compare in order,
 * primitives with `===`. Browser safe by construction: it does not use the
 * shared canonicalizer, which pulls in `node:crypto`.
 */
export function structurallyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => structurallyEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a).filter((k) => a[k] !== undefined);
    const keysB = Object.keys(b).filter((k) => b[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.hasOwn(b, k) && structurallyEqual(a[k], b[k]));
  }
  return false;
}

/** Both sides normalized with the document schema, then structurally compared. False when either is not a valid document. */
export function sameFlowDocument(a: unknown, b: unknown): boolean {
  const na = normalizeAnyFlowDocument(a);
  const nb = normalizeAnyFlowDocument(b);
  return na !== null && nb !== null && structurallyEqual(na, nb);
}
