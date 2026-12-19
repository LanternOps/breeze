import { describe, expect, it } from 'vitest';
import { compileFlowForm } from './compile';
import { normalizeFlowDocument, sameFlowDocument, structurallyEqual } from './equality';
import { FORM_CASES } from './testCases';

describe('structurallyEqual', () => {
  it('structurallyEqual ignores key order and respects array order', () => {
    expect(structurallyEqual({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1 })).toBe(true);
    expect(structurallyEqual({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(structurallyEqual([1], [1, 2])).toBe(false);
    expect(structurallyEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(structurallyEqual({ a: 1, b: 2 }, { a: 1, c: 2 })).toBe(false);
  });
  it('treats primitives strictly and an undefined key as absent', () => {
    expect(structurallyEqual(1, '1')).toBe(false);
    expect(structurallyEqual(null, undefined)).toBe(false);
    expect(structurallyEqual({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(structurallyEqual({ a: {} }, { a: [] })).toBe(false);
  });
});

describe('sameFlowDocument', () => {
  const doc = compileFlowForm(FORM_CASES[0]![1]);
  it('sameFlowDocument treats a missing defaulted step field as equal to its default', () => {
    const trimmed = structuredClone(doc) as { steps: Array<Record<string, unknown>> };
    delete trimmed.steps[0]!.approval;
    expect(sameFlowDocument(doc, trimmed)).toBe(true);
    // The schema default for onFailure is stop, not the converter's continue: dropping it changes the document.
    const changed = structuredClone(doc) as { steps: Array<Record<string, unknown>> };
    delete changed.steps[0]!.onFailure;
    expect(sameFlowDocument(doc, changed)).toBe(false);
  });
  it('sameFlowDocument compares two v2 documents, omitted defaults included', () => {
    const v2 = {
      version: 2,
      name: 'Two triggers',
      triggers: [{ id: '11111111-1111-4111-8111-111111111111', kind: 'event', eventType: 'device.online' }],
      steps: [{ id: 'look', tool: 'list_devices' }],
    };
    expect(sameFlowDocument(v2, { ...structuredClone(v2), quietPeriodMinutes: 60 })).toBe(true);
    expect(sameFlowDocument(v2, { ...structuredClone(v2), quietPeriodMinutes: 0 })).toBe(false);
    expect(sameFlowDocument(v2, doc)).toBe(false);
  });
  it('sameFlowDocument compares a form-compiled document whose new trigger has no id yet', () => {
    const sent = compileFlowForm(FORM_CASES[0]![1]);
    expect(sent.triggers[0]!.id).toBeUndefined();
    expect(sameFlowDocument(sent, structuredClone(sent))).toBe(true);
    // Once the server minted the id, the stored document is a different one: the editor saves again only after an edit.
    const stored = { ...sent, triggers: [{ ...sent.triggers[0]!, id: '11111111-1111-4111-8111-111111111111' }] };
    expect(sameFlowDocument(sent, stored)).toBe(false);
  });
  it('sameFlowDocument tells a v1 document from the v2 document that behaves the same', () => {
    const v2 = compileFlowForm(FORM_CASES[0]![1]);
    const { triggers: _t, quietPeriodMinutes: _q, ...rest } = v2;
    const v1 = { ...rest, version: 1, trigger: { type: 'schedule', cron: '0 2 * * *', timezone: 'UTC' } };
    expect(sameFlowDocument(v1, structuredClone(v1))).toBe(true);
    expect(sameFlowDocument(v1, v2)).toBe(false);
  });
  it('sameFlowDocument is false for an invalid document', () => {
    expect(sameFlowDocument(doc, { nope: true })).toBe(false);
    expect(sameFlowDocument({ nope: true }, { nope: true })).toBe(false);
    expect(normalizeFlowDocument('x')).toBeNull();
  });
});
