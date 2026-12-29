import { describe, expect, it } from 'vitest';
import { compileFlowForm, sameFlowDocument, type FlowFormValues } from '@breeze/shared';
import type { FlowPrefill } from '@/lib/flowPrefill';
import {
  documentToText,
  editorFromDocument,
  editorFromText,
  editorFromValues,
  flowValuesFromPrefill,
  hashWithTab,
  isEditableStatus,
  newFlowValues,
  stepsToShow,
  parseDocumentText,
  withFormValues,
  withSavedDocument,
  withTabSwitch,
  withText,
} from './editorState';

const SCRIPT = '33333333-3333-4333-8333-333333333333';
const CHANNEL = '55555555-5555-4555-8555-555555555555';
const formValues: FlowFormValues = {
  name: 'Nightly cleanup',
  triggers: [{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }],
  quietPeriodMinutes: 60,
  target: { kind: 'target', target: { type: 'all' } },
  actions: [{ type: 'run_script', scriptId: SCRIPT, whenOffline: 'queue' }],
  onFailure: { mode: 'stop' },
};

describe('editorState', () => {
  it('a form-built document opens with editable form values', () => {
    const s = editorFromDocument(compileFlowForm(formValues));
    expect(s.formValues).toEqual(formValues);
    expect(s.formLocked).toBeNull();
    expect(JSON.parse(s.text)).toEqual(compileFlowForm(formValues));
  });

  it('a loaded per-device on-failure notice (a flow moved from a Job) is kept on every form change, never rewritten to a summary', () => {
    const perDevice: FlowFormValues = { ...formValues, onFailure: { mode: 'notify', channelIds: [CHANNEL], notice: 'perDevice' } };
    const loaded = editorFromDocument(compileFlowForm(perDevice));
    expect(loaded.formValues?.onFailure).toEqual({ mode: 'notify', channelIds: [CHANNEL], notice: 'perDevice' });
    const renamed = withFormValues(loaded, { ...loaded.formValues!, name: 'Renamed' });
    const saved = JSON.parse(renamed.text) as { steps: Array<{ id: string }> };
    expect(saved.steps.map((s) => s.id)).toEqual(['a0_run_script', 'a0_failed', 'a0_failnotice_0']);
    expect(sameFlowDocument(saved, compileFlowForm({ ...perDevice, name: 'Renamed' }))).toBe(true);
  });

  it('a loaded summary notice reopens as a summary', () => {
    const summary: FlowFormValues = { ...formValues, onFailure: { mode: 'notify', channelIds: [CHANNEL], notice: 'summary' } };
    const loaded = editorFromDocument(compileFlowForm(summary));
    expect(loaded.formValues?.onFailure).toEqual(summary.onFailure);
    expect((JSON.parse(loaded.text) as { steps: Array<{ id: string }> }).steps.map((s) => s.id)).toEqual(['a0_run_script', 'a0_failsummary_0']);
  });

  it('a document with limits opens with the form locked', () => {
    const doc = { ...compileFlowForm(formValues), limits: { monthlyRuns: 5 } };
    const s = editorFromDocument(doc);
    expect(s.formValues).toBeNull();
    expect(s.formLocked).toBe('differs_after_recompile');
    // The text keeps every field: nothing is dropped.
    expect(JSON.parse(s.text).limits).toEqual({ monthlyRuns: 5 });
  });

  it('a form change recompiles the document text', () => {
    const s = withFormValues(editorFromValues(formValues), { ...formValues, name: 'Renamed' });
    expect(JSON.parse(s.text).name).toBe('Renamed');
    expect(s.formValues?.name).toBe('Renamed');
  });

  it('an in-progress form value that makes the document invalid keeps the form editable', () => {
    const s = withTabSwitch(withFormValues(editorFromValues(formValues), { ...formValues, name: '' }));
    expect(s.formValues?.name).toBe('');
    expect(s.formLocked).toBeNull();
  });

  it('a Document-tab edit that makes the document non-form locks the form on the next switch, and keeps the text', () => {
    const start = editorFromValues(formValues);
    const doc = JSON.parse(start.text);
    doc.steps[0].timeoutSec = 600;
    const edited = withText(start, documentToText(doc));
    const back = withTabSwitch(edited);
    expect(back.formValues).toBeNull();
    expect(back.formLocked).toBe('differs_after_recompile');
    expect(JSON.parse(back.text).steps[0].timeoutSec).toBe(600);
  });

  it('a Document-tab edit that stays form-shaped re-derives the form values', () => {
    const start = editorFromValues(formValues);
    const doc = JSON.parse(start.text);
    doc.name = 'Edited in JSON';
    const back = withTabSwitch(withText(start, documentToText(doc)));
    expect(back.formValues?.name).toBe('Edited in JSON');
  });

  it('a parse error locks the form as invalid_document', () => {
    const back = withTabSwitch(withText(editorFromValues(formValues), '{ nope'));
    expect(back.formValues).toBeNull();
    expect(back.formLocked).toBe('invalid_document');
  });

  it('a single script under continue reopens as stop, and that is not an unsaved change', () => {
    const asContinue = compileFlowForm({ ...formValues, onFailure: { mode: 'continue' } });
    const reopened = editorFromDocument(asContinue);
    expect(reopened.formValues?.onFailure).toEqual({ mode: 'stop' });
    expect(sameFlowDocument(JSON.parse(reopened.text), asContinue)).toBe(true);
    // The form's own recompile of the reopened values is the same document too.
    expect(sameFlowDocument(compileFlowForm(reopened.formValues as FlowFormValues), asContinue)).toBe(true);
  });

  it('parseDocumentText reports an error for empty or malformed text', () => {
    expect(parseDocumentText('').ok).toBe(false);
    expect(parseDocumentText('{').ok).toBe(false);
    expect(parseDocumentText('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
  });

  it('draft, disabled and paused are editable; enabled is not', () => {
    expect(isEditableStatus('draft')).toBe(true);
    expect(isEditableStatus('disabled')).toBe(true);
    expect(isEditableStatus('paused')).toBe(true);
    expect(isEditableStatus('enabled')).toBe(false);
  });

  it('a new flow starts as a scheduled script with no devices chosen (never all devices) and an empty name', () => {
    const v = newFlowValues('Europe/Berlin');
    expect(v.name).toBe('');
    expect(v.triggers).toEqual([{ kind: 'schedule', cron: '0 2 * * *', timezone: 'Europe/Berlin' }]);
    expect(v.quietPeriodMinutes).toBe(60);
    expect(v.target).toEqual({ kind: 'unset' });
    expect(v.actions).toEqual([{ type: 'run_script', scriptId: '', whenOffline: 'queue' }]);
    expect(v.onFailure).toEqual({ mode: 'stop' });
  });

  describe('withSavedDocument', () => {
    const savedWithIds = () => {
      const doc = compileFlowForm(formValues) as unknown as { triggers: Array<Record<string, unknown>> };
      return { ...doc, triggers: doc.triggers.map((t, i) => ({ ...t, id: `77777777-7777-4777-8777-00000000000${i}` })) };
    };

    it('replaces the editor with the saved document when the text is still what was sent', () => {
      const state = editorFromValues(formValues);
      const saved = savedWithIds();
      const next = withSavedDocument(state, state.text, saved);
      expect(next).toEqual(editorFromDocument(saved));
      expect(next.formValues?.triggers[0]).toMatchObject({ id: '77777777-7777-4777-8777-000000000000' });
    });

    it('leaves the editor alone when the text changed while the save was in flight', () => {
      const state = editorFromValues(formValues);
      const sent = state.text;
      const typed = withFormValues(state, { ...formValues, name: 'Typed meanwhile' });
      expect(withSavedDocument(typed, sent, savedWithIds())).toBe(typed);
    });
  });
});

describe('the choice of a run dialog (#15671)', () => {
  const prefill: FlowPrefill = {
    owner: { scope: 'organization', orgId: 'org-1' },
    script: { id: SCRIPT, name: 'Clean' },
    target: { type: 'devices', items: [{ id: 'd1', name: 'PC-01' }, { id: 'd2', name: 'PC-02' }] },
    flowName: 'Clean on 2 devices',
    from: '/devices',
  };

  it('fills a new flow with it: every night in the given time zone, offline devices wait', () => {
    expect(flowValuesFromPrefill({ ...prefill, parameters: { days: 7 }, runAs: 'user' }, 'Asia/Tokyo')).toEqual({
      ...newFlowValues('Asia/Tokyo'),
      name: 'Clean on 2 devices',
      target: { kind: 'target', target: { type: 'devices', deviceIds: ['d1', 'd2'] } },
      actions: [{ type: 'run_script', scriptId: SCRIPT, parameters: { days: 7 }, runAs: 'user', whenOffline: 'queue' }],
    });
  });

  it('writes no identity and no parameters that the dialog did not give', () => {
    const [action] = flowValuesFromPrefill({ ...prefill, parameters: {} }, 'UTC').actions;
    expect(action).toEqual({ type: 'run_script', scriptId: SCRIPT, whenOffline: 'queue' });
  });

  it('names groups, and chooses nothing for an empty list', () => {
    expect(flowValuesFromPrefill({ ...prefill, target: { type: 'groups', items: [{ id: 'g1', name: 'Kiosks' }] } }, 'UTC').target)
      .toEqual({ kind: 'target', target: { type: 'groups', groupIds: ['g1'] } });
    expect(flowValuesFromPrefill({ ...prefill, target: { type: 'devices', items: [] } }, 'UTC').target).toEqual({ kind: 'unset' });
  });

  it('a stored text opens as it was typed: in the form, locked, or not JSON', () => {
    const shaped = JSON.stringify(compileFlowForm(formValues));
    expect(editorFromText(shaped)).toMatchObject({ text: shaped, formLocked: null, formValues });
    const other = JSON.stringify({ ...compileFlowForm(formValues), limits: { monthlyRuns: 5 } });
    expect(editorFromText(other)).toMatchObject({ text: other, formValues: null });
    expect(editorFromText('{ "name": ')).toEqual({ text: '{ "name": ', formValues: null, formLocked: 'invalid_document', formText: null });
  });

  it('changes the tab in the address and keeps its other keys', () => {
    expect(hashWithTab('', 'document')).toBe('#document');
    expect(hashWithTab('#form', 'document')).toBe('#document');
    expect(hashWithTab('#from=@ab', 'document')).toBe('#document&from=@ab');
    expect(hashWithTab('#document&from=@ab', 'form')).toBe('#form&from=@ab');
  });
});

describe('stepsToShow', () => {
  it('takes only objects with a tool, and leaves out what a list cannot print', () => {
    expect(stepsToShow({ steps: [null, 3, 'x', [], { id: 'a' }, { tool: 1 }, { id: {}, tool: 'notify', input: null, when: {}, forEach: {}, timeoutSec: 'x' }] }))
      .toEqual([{ id: '1', tool: 'notify', input: {} }]);
    for (const doc of [null, 3, [], {}, { steps: null }, { steps: {} }]) expect(stepsToShow(doc)).toEqual([]);
  });

  it('keeps a whole step as it is', () => {
    const step = { id: 'a', tool: 'run_script', input: { scriptId: 's' }, when: 'x', forEach: { items: 'y' }, timeoutSec: 5, approval: 'default' };
    expect(stepsToShow({ steps: [step] })).toEqual([step]);
  });
});
