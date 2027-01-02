import { describe, expect, it } from 'vitest';
import {
  addEvidenceSchema,
  createDeliverableSchema,
  deliverOccurrenceSchema,
  moveDeliverablesSchema,
  rescheduleOccurrenceSchema,
  bulkRescheduleOccurrencesSchema,
  listOccurrencesQuerySchema,
  updateDeliverableSchema,
} from './serviceDeliverables';

const base = { name: 'Sign-in log review', cadence: 'monthly', anchorDueDate: '2026-10-31', effectiveFrom: '2026-10-01' };

describe('serviceDeliverables validators', () => {
  it('accepts a minimal create payload with defaults', () => {
    const r = createDeliverableSchema.parse(base);
    expect(r.leadDays).toBe(7);
    expect(r.graceDays).toBe(14);
    expect(r.artifactRequired).toBe(true);
    expect(r.completionMode).toBe('on_ticket_resolve');
    expect(r.portalVisible).toBe(true);
  });
  it('takes an evidence report type or a report id, never both (#11566)', () => {
    const type = 'ticket_sla_performance';
    const id = '55555555-5555-4555-8555-555555555555';
    expect(createDeliverableSchema.parse({ ...base, autoEvidenceReportType: type }).autoEvidenceReportType).toBe(type);
    expect(updateDeliverableSchema.parse({ autoEvidenceReportType: type })).toEqual({ autoEvidenceReportType: type });
    for (const other of [id, null]) {
      expect(createDeliverableSchema.safeParse({ ...base, autoEvidenceReportType: type, autoEvidenceReportId: other }).success).toBe(false);
      expect(updateDeliverableSchema.safeParse({ autoEvidenceReportType: type, autoEvidenceReportId: other }).success).toBe(false);
    }
    // Only a managed type can be provisioned.
    expect(createDeliverableSchema.safeParse({ ...base, autoEvidenceReportType: 'device_inventory' }).success).toBe(false);
  });
  it('rejects effectiveUntil before effectiveFrom', () =>
    expect(createDeliverableSchema.safeParse({ ...base, effectiveUntil: '2026-09-01' }).success).toBe(false));
  it('rejects unknown cadence and negative days', () => {
    expect(createDeliverableSchema.safeParse({ ...base, cadence: 'continuous' }).success).toBe(false);
    expect(createDeliverableSchema.safeParse({ ...base, leadDays: -1 }).success).toBe(false);
  });
  it('update forbids changing cadence (spec §16: history is not rewritten)', () =>
    expect(updateDeliverableSchema.safeParse({ cadence: 'annual' }).success).toBe(false));
  it('update forbids changing anchorDueDate and accepts active', () => {
    expect(updateDeliverableSchema.safeParse({ anchorDueDate: '2026-11-30' }).success).toBe(false);
    expect(updateDeliverableSchema.parse({ active: false })).toEqual({ active: false });
  });
  it('update still enforces the effective range', () =>
    expect(
      updateDeliverableSchema.safeParse({ effectiveFrom: '2026-10-01', effectiveUntil: '2026-09-01' }).success,
    ).toBe(false));
  it('deliver accepts note and report-run evidence refs only in W01', () => {
    expect(
      deliverOccurrenceSchema.parse({
        note: 'done',
        evidence: [{ kind: 'report_run', reportRunId: '11111111-1111-4111-8111-111111111111' }],
      }).evidence,
    ).toHaveLength(1);
  });
  it('accepts a document evidence ref now that W03 has landed', () => {
    const parsed = deliverOccurrenceSchema.parse({ evidence: [{ kind: 'document', documentId: '11111111-1111-4111-8111-111111111111' }] });
    expect(parsed.evidence).toEqual([{ kind: 'document', documentId: '11111111-1111-4111-8111-111111111111' }]);
  });
  it('still rejects a document ref with no documentId or a non-guid one', () => {
    expect(deliverOccurrenceSchema.safeParse({ evidence: [{ kind: 'document' }] }).success).toBe(false);
    expect(addEvidenceSchema.safeParse({ kind: 'document', documentId: 'nope' }).success).toBe(false);
  });
  it('accepts a signed-agreement (contract_document) evidence ref (#9312)', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(addEvidenceSchema.parse({ kind: 'contract_document', contractDocumentId: id })).toEqual({ kind: 'contract_document', contractDocumentId: id });
    expect(deliverOccurrenceSchema.parse({ evidence: [{ kind: 'contract_document', contractDocumentId: id }] }).evidence).toHaveLength(1);
    expect(addEvidenceSchema.safeParse({ kind: 'contract_document', contractDocumentId: 'nope' }).success).toBe(false);
    expect(addEvidenceSchema.safeParse({ kind: 'contract_document' }).success).toBe(false);
  });
  it('addEvidence requires a guid', () =>
    expect(addEvidenceSchema.safeParse({ kind: 'report_run', reportRunId: 'nope' }).success).toBe(false));
  it('reschedule requires an ISO date', () =>
    expect(rescheduleOccurrenceSchema.safeParse({ dueAt: '31/10/2026' }).success).toBe(false));

  it('listOccurrencesQuerySchema: state and order are optional and take only known values', () => {
    expect(listOccurrencesQuerySchema.parse({})).toEqual({ limit: 24 });
    expect(listOccurrencesQuerySchema.parse({ state: 'live', order: 'asc', limit: '1' })).toEqual({ state: 'live', order: 'asc', limit: 1 });
    expect(listOccurrencesQuerySchema.safeParse({ state: 'missed' }).success).toBe(false);
    expect(listOccurrencesQuerySchema.safeParse({ order: 'oldest' }).success).toBe(false);
  });

  describe('bulkRescheduleOccurrencesSchema (#9314)', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    it('accepts ids + dueAt, or ids + shiftDays', () => {
      expect(bulkRescheduleOccurrencesSchema.safeParse({ occurrenceIds: [id], dueAt: '2026-11-30' }).success).toBe(true);
      expect(bulkRescheduleOccurrencesSchema.safeParse({ occurrenceIds: [id], shiftDays: -7 }).success).toBe(true);
    });
    it('requires exactly one of dueAt / shiftDays', () => {
      expect(bulkRescheduleOccurrencesSchema.safeParse({ occurrenceIds: [id] }).success).toBe(false);
      expect(bulkRescheduleOccurrencesSchema.safeParse({ occurrenceIds: [id], dueAt: '2026-11-30', shiftDays: 1 }).success).toBe(false);
    });
    it('bounds the id list to 1..100 uuids and shiftDays to an integer', () => {
      expect(bulkRescheduleOccurrencesSchema.safeParse({ occurrenceIds: [], dueAt: '2026-11-30' }).success).toBe(false);
      expect(bulkRescheduleOccurrencesSchema.safeParse({ occurrenceIds: Array(101).fill(id), dueAt: '2026-11-30' }).success).toBe(false);
      expect(bulkRescheduleOccurrencesSchema.safeParse({ occurrenceIds: ['nope'], dueAt: '2026-11-30' }).success).toBe(false);
      expect(bulkRescheduleOccurrencesSchema.safeParse({ occurrenceIds: [id], shiftDays: 1.5 }).success).toBe(false);
    });
  });

  // ── #5808 W03: internal instructions + the checklist-template pointer ─────
  it('create accepts instructions and checklistTemplateId', () => {
    const out = createDeliverableSchema.parse({ ...base, instructions: 'Check X before Y', checklistTemplateId: '11111111-1111-4111-8111-111111111111' });
    expect(out.instructions).toBe('Check X before Y');
    expect(out.checklistTemplateId).toBe('11111111-1111-4111-8111-111111111111');
  });
  it('create omits both when absent, rather than defaulting them', () => {
    const out = createDeliverableSchema.parse(base);
    expect(out.instructions).toBeUndefined();
    expect(out.checklistTemplateId).toBeUndefined();
  });
  it('update accepts clearing BOTH to null', () => {
    // updateDeliverableSchema is written out longhand, so a field added only to
    // the create shape would be a silent gap where an update cannot clear it.
    expect(updateDeliverableSchema.parse({ instructions: null, checklistTemplateId: null }))
      .toEqual({ instructions: null, checklistTemplateId: null });
  });
  it('rejects a non-guid checklistTemplateId and over-long instructions', () => {
    expect(createDeliverableSchema.safeParse({ ...base, checklistTemplateId: 'nope' }).success).toBe(false);
    expect(updateDeliverableSchema.safeParse({ checklistTemplateId: 'nope' }).success).toBe(false);
    expect(createDeliverableSchema.safeParse({ ...base, instructions: 'x'.repeat(10001) }).success).toBe(false);
  });
});

describe('moveDeliverablesSchema (#9302)', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  it('accepts 1..200 ids with a contract id or null', () => {
    expect(moveDeliverablesSchema.safeParse({ deliverableIds: [id], contractId: id }).success).toBe(true);
    expect(moveDeliverablesSchema.safeParse({ deliverableIds: Array(200).fill(id), contractId: null }).success).toBe(true);
  });
  it('rejects empty, oversized, non-uuid, and missing contractId', () => {
    expect(moveDeliverablesSchema.safeParse({ deliverableIds: [], contractId: null }).success).toBe(false);
    expect(moveDeliverablesSchema.safeParse({ deliverableIds: Array(201).fill(id), contractId: null }).success).toBe(false);
    expect(moveDeliverablesSchema.safeParse({ deliverableIds: ['x'], contractId: null }).success).toBe(false);
    expect(moveDeliverablesSchema.safeParse({ deliverableIds: [id] }).success).toBe(false);
  });
});
