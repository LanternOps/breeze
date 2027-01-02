/**
 * #13824 B2a — the stable ids of a v2 flow document's triggers.
 *
 * A trigger keeps its id for as long as it is the same trigger of the same
 * flow: run records, occurrence keys and the per-trigger schedule cursor use
 * it. The server owns the ids. A sent id is kept only when it is one of the
 * flow's own; a trigger sent without one takes the id of the flow's trigger
 * with the same schedule or event; everything else gets a new id (the rules of
 * a config-policy automation's triggers, contract C9).
 */
import { randomUUID } from 'node:crypto';
import { canonicalizeTimezone, flowDocumentV2Schema, type FlowJobTrigger } from '@breeze/shared';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The triggers of a stored v2 document; none for a v1 document, whose trigger has no id to carry over. */
export function storedFlowTriggers(definition: unknown): FlowJobTrigger[] {
  const parsed = flowDocumentV2Schema.safeParse(definition);
  return parsed.success ? parsed.data.triggers : [];
}

/** The webhook trigger of a stored definition of either version, read as stored (it may not parse); else null. */
export function storedWebhookTrigger(definition: unknown): Record<string, unknown> | null {
  if (!isRecord(definition)) return null;
  if (isRecord(definition.trigger)) return definition.trigger.type === 'webhook' ? definition.trigger : null;
  if (!Array.isArray(definition.triggers)) return null;
  return (definition.triggers as unknown[]).filter(isRecord).find((t) => t.kind === 'webhook') ?? null;
}

function sameTrigger(sent: Record<string, unknown>, own: FlowJobTrigger): boolean {
  if (sent.kind !== own.kind) return false;
  switch (own.kind) {
    case 'schedule': return sent.cron === own.cron && sent.timezone === own.timezone;
    case 'event': return sent.eventType === own.eventType;
    case 'webhook': return true;
  }
}

/** The trigger with its zone under the name of today: US/Central and America/Chicago are one zone. */
const inCurrentZone = <T extends object>(t: T): T =>
  ('timezone' in t ? { ...t, timezone: canonicalizeTimezone(t.timezone) ?? t.timezone } : t);

/**
 * `document` with every trigger's id settled against the flow's `previous`
 * triggers. A v1 document, and anything that is not a triggers list, is
 * returned as sent: the document schema judges it. So is an id that is not a
 * uuid, and one sent twice.
 */
export function adoptFlowTriggerIds(document: unknown, previous: readonly FlowJobTrigger[]): unknown {
  if (!isRecord(document) || document.version !== 2 || !Array.isArray(document.triggers)) return document;
  const sent: unknown[] = document.triggers;
  const own = new Map(previous.map((t) => [t.id.toLowerCase(), t]));
  const ownIdOf = (t: unknown): string | null => {
    const id = isRecord(t) && typeof t.id === 'string' ? t.id.toLowerCase() : null;
    return id !== null && own.has(id) ? id : null;
  };
  const taken = new Set(sent.map(ownIdOf).filter((id): id is string => id !== null));

  const ids = sent.map(ownIdOf);
  const needsId = (t: unknown): t is Record<string, unknown> =>
    isRecord(t) && (t.id === undefined || (typeof t.id === 'string' && UUID_RE.test(t.id)));
  // First the whole list by the same spelling, so that another name of a zone never takes the id of an exact match.
  for (const as of [<T extends object>(t: T) => t, inCurrentZone]) {
    sent.forEach((t, index) => {
      if (ids[index] || !needsId(t)) return;
      const match = previous.find((p) => !taken.has(p.id.toLowerCase()) && sameTrigger(as(t), as(p)));
      if (match) taken.add(ids[index] = match.id.toLowerCase());
    });
  }
  const triggers = sent.map((t, index) => {
    const id = ids[index] ?? (needsId(t) ? randomUUID() : null);
    return id === null ? t : { ...(t as object), id };
  });
  return { ...document, triggers };
}
