/**
 * Pure state for the manual flow editor (flows completion W01e, #12438).
 *
 * The document JSON text is what gets saved, from either tab. The form holds
 * its own values while it is the active surface, and the text is compiled
 * from them on every change. A Document-tab edit leaves the form values alone
 * until the person switches back; then the form is re-derived from the text
 * with `recognizeFlowForm`, and is locked (read-only) when the text is not a
 * document the form can rebuild exactly. Saving from the form can therefore
 * never drop a field that only the Document tab can express.
 */
import {
  compileFlowForm,
  recognizeFlowForm,
  type FlowDocumentV1,
  type FlowFormRecognition,
  type FlowFormValues,
  type FlowStatus,
  QUIET_PERIOD_MINUTES,
} from '@breeze/shared';
import type { FlowPrefill } from '@/lib/flowPrefill';
import { hashLedBy } from '../stepHash';

export type EditorTab = 'form' | 'document';
export const EDITOR_TABS: readonly EditorTab[] = ['form', 'document'];

/** The hash with this tab in front, and its other keys (`from=@…`) as they are. */
export function hashWithTab(hash: string, tab: EditorTab): string {
  return hashLedBy(hash, tab);
}

export type FormLockReason = Extract<FlowFormRecognition, { formShaped: false }>['reason'];

export interface EditorState {
  /** The document as JSON text: what Save sends, after a parse. */
  text: string;
  /** Editable form values, or null when the form is locked. */
  formValues: FlowFormValues | null;
  formLocked: FormLockReason | null;
  /** The text the form last produced; a different `text` means the Document tab edited it. */
  formText: string | null;
}

/** The API's editable statuses (`EDITABLE_STATUSES` in services/flows/service.ts). */
export function isEditableStatus(status: FlowStatus): boolean {
  return status === 'draft' || status === 'disabled' || status === 'paused';
}

export function documentToText(doc: unknown): string {
  return JSON.stringify(doc, null, 2);
}

export type ParsedText = { ok: true; value: unknown } | { ok: false; error: string };

/** JSON.parse with the engine's message on failure (empty text fails too). */
export function parseDocumentText(text: string): ParsedText {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (err) {
    return { ok: false, error: err instanceof Error && err.message ? err.message : String(err) };
  }
}

/**
 * What a new flow starts as: a nightly script, stop on failure. No devices are
 * chosen (#14538 review): the editor never picks "all devices" for the person,
 * so Save is held until they choose in the Devices section.
 */
export function newFlowValues(timezone: string): FlowFormValues {
  return {
    name: '',
    triggers: [{ kind: 'schedule', cron: '0 2 * * *', timezone }],
    quietPeriodMinutes: QUIET_PERIOD_MINUTES.default,
    target: { kind: 'unset' },
    actions: [{ type: 'run_script', scriptId: '', whenOffline: 'queue' }],
    onFailure: { mode: 'stop' },
  };
}

/** A new flow with the choice of a run dialog filled in (#15671). */
export function flowValuesFromPrefill(prefill: FlowPrefill, timezone: string): FlowFormValues {
  const { script, parameters, runAs, target } = prefill;
  const ids = target.items.map((item) => item.id);
  return {
    ...newFlowValues(timezone),
    name: prefill.flowName,
    target: ids.length === 0
      ? { kind: 'unset' }
      : { kind: 'target', target: target.type === 'devices' ? { type: 'devices', deviceIds: ids } : { type: 'groups', groupIds: ids } },
    actions: [{
      type: 'run_script',
      scriptId: script.id,
      ...(parameters && Object.keys(parameters).length > 0 ? { parameters } : {}),
      ...(runAs ? { runAs } : {}),
      whenOffline: 'queue',
    }],
  };
}

export function editorFromValues(values: FlowFormValues): EditorState {
  const text = documentToText(compileFlowForm(values));
  return { text, formValues: values, formLocked: null, formText: text };
}

export function editorFromDocument(doc: unknown): EditorState {
  const text = documentToText(doc);
  const recognized = recognizeFlowForm(doc);
  return recognized.formShaped
    ? { text, formValues: recognized.values, formLocked: null, formText: text }
    : { text, formValues: null, formLocked: recognized.reason, formText: null };
}

/** A text kept from before a reload, as it was typed: also one that is not JSON. */
export function editorFromText(text: string): EditorState {
  const parsed = parseDocumentText(text);
  if (!parsed.ok) return { text, formValues: null, formLocked: 'invalid_document', formText: null };
  const state = editorFromDocument(parsed.value);
  return { ...state, text, formText: state.formValues && text };
}

export function withFormValues(state: EditorState, values: FlowFormValues): EditorState {
  const text = documentToText(compileFlowForm(values));
  return { ...state, text, formValues: values, formLocked: null, formText: text };
}

/**
 * After a successful save: the server mints ids for triggers sent without
 * one, so the editor text (no ids) would differ from the stored baseline (ids)
 * and a second Save would PUT again, bumping the draft version and
 * invalidating a webhook secret minted for the older draft. Adopt the saved
 * document, unless the person typed while the save was in flight.
 */
export function withSavedDocument(state: EditorState, sentText: string, savedDefinition: unknown): EditorState {
  if (state.text !== sentText) return state;
  return editorFromDocument(savedDefinition);
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The steps of a typed document that a list can show: objects with a `tool`.
 * A field of another type than the list prints is left out here; the text and
 * what is saved stay as typed.
 */
export function stepsToShow(doc: unknown): FlowDocumentV1['steps'] {
  const steps = isRecord(doc) && Array.isArray(doc.steps) ? doc.steps : [];
  return steps.filter((step) => isRecord(step) && typeof step.tool === 'string').map((step, index) => ({
    ...step,
    id: typeof step.id === 'string' ? step.id : `${index + 1}`,
    input: isRecord(step.input) ? step.input : {},
    when: typeof step.when === 'string' ? step.when : undefined,
    forEach: isRecord(step.forEach) && typeof step.forEach.items === 'string' ? step.forEach : undefined,
    timeoutSec: typeof step.timeoutSec === 'number' ? step.timeoutSec : undefined,
  })) as unknown as FlowDocumentV1['steps'];
}

export type FirstSaveAddition = 'eventLimit' | 'eventLimitAndRunNow' | 'runNow';

/**
 * What storing `next` over a flow stored as version 1 adds, or null (#13824).
 * A version 2 flow has the event run limit when an event starts it, and Run
 * now whatever its triggers; of the version 1 flows only a manual one has Run
 * now. A document typed as version 1 is stored as version 1 and adds nothing.
 */
export function firstSaveAddition(stored: unknown, next: unknown): FirstSaveAddition | null {
  if (!isRecord(stored) || stored.version !== 1 || !isRecord(next) || next.version !== 2) return null;
  const eventLimit = Array.isArray(next.triggers) && next.triggers.some((tr) => isRecord(tr) && tr.kind === 'event');
  const runNow = !(isRecord(stored.trigger) && stored.trigger.type === 'manual');
  if (eventLimit) return runNow ? 'eventLimitAndRunNow' : 'eventLimit';
  return runNow ? 'runNow' : null;
}

export function withText(state: EditorState, text: string): EditorState {
  return { ...state, text };
}

/** Called when the Form tab becomes active: re-derive it if the Document tab changed the text. */
export function withTabSwitch(state: EditorState): EditorState {
  if (state.formText !== null && state.text === state.formText) return state;
  const parsed = parseDocumentText(state.text);
  if (!parsed.ok) return { ...state, formValues: null, formLocked: 'invalid_document', formText: null };
  const recognized = recognizeFlowForm(parsed.value);
  return recognized.formShaped
    ? { ...state, formValues: recognized.values, formLocked: null, formText: state.text }
    : { ...state, formValues: null, formLocked: recognized.reason, formText: null };
}
