import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import {
  FLOW_LIMITS,
  formNeedsTarget,
  sameFlowDocument,
  type DeploymentTargetConfig,
  type FlowDetailDto,
  type FlowFormValues,
  type FlowValidationResult,
} from '@breeze/shared';
import { useJwtClaims } from '@/lib/authScope';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { replaceUrl } from '@/lib/replaceUrl';
import { ActionError } from '@/lib/runAction';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { dropFlowPrefill, updateFlowPrefill, type FlowPrefillOwner } from '@/lib/flowPrefill';
import { returnAddress } from '@/lib/listReturn';
import { parseHashGrammar } from '@/lib/hashParams';
import { useHashState } from '@/lib/useHashState';
import { useAuthStore } from '../../../stores/auth';
import { useFlowsGate } from '../../../stores/featuresStore';
import { useNewRecordOrg, type NewRecordOrg } from '../../../hooks/useNewRecordOrg';
import { useDefaultTimezone } from '../../../hooks/useDefaultTimezone';
import { useOrgStore } from '../../../stores/orgStore';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../../shared/OverflowTabs';
import { PageHeader } from '../../shared/PageHeader';
import { ScriptScope } from '../../scripts/ScriptScope';
import { RecordState } from '../../shared/record';
import { loadErrorFromThrown, StateRegion, type LoadError } from '../../shared/states';
import { showToast } from '../../shared/Toast';
import { useUnsavedGuard } from '../../settings/partnerSettings/useUnsavedGuard';
import { createFlowDraft, disableFlow, getFlow, isDraftInlineFailure, updateFlowDraft, type EnableFlowResult } from '../api';
import { targetIsOrgBound } from '../../filters/orgBoundFilter';
import { targetHasOrgPicks, useOwnerChangeQuestion } from '../../filters/useOwnerChangeQuestion';
import { NewRecordListsFailed } from '../../shared/NewRecordOrgField';
import { targetFilterError } from '../../filters/targetFilterCompleteness';
import { hasBlockingTriggerIssue } from '../../configurationPolicies/featureTabs/AutomationTriggerList';
import { flowLookupOwner, resetFlowLookups } from '../flowLookups';
import { FlowEnableDialog } from '../FlowEnableDialog';
import { FlowIssuesPanel } from '../FlowIssuesPanel';
import { FlowStepList } from '../FlowStepList';
import { SCRIPT_TOOLS } from '../useFlowStepNames';
import { FlowsUnavailable } from '../FlowsUnavailable';
import { useMayChangeFlow } from '../useMayChangeFlow';
import { FlowDocumentTab } from './FlowDocumentTab';
import { FlowFormView, type FailedLists } from './FlowFormView';
import { FlowOwnerSection, type FlowOwner } from './FlowOwnerSection';
import { FlowPrefillGone, FlowPrefillNotice } from './FlowPrefillNotice';
import {
  EDITOR_TABS,
  editorFromDocument,
  editorFromText,
  editorFromValues,
  firstSaveAddition,
  flowValuesFromPrefill,
  hashWithTab,
  isEditableStatus,
  newFlowValues,
  parseDocumentText,
  stepsToShow,
  withFormValues,
  withSavedDocument,
  withTabSwitch,
  withText,
  type EditorState,
  type EditorTab,
} from './editorState';
import type { TypedNames } from './scriptParameterNames';
import { useFlowPrefillEntry, type NewFlowPhase, type OpenedFlowPrefill } from './useFlowPrefillEntry';
import { useFlowValidation } from './useFlowValidation';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A filter whose groups are walkable (empty groups included); anything else is left to the server's validation. */
const isGroupShape = (g: unknown): boolean =>
  isRecord(g) && Array.isArray(g.conditions)
  && g.conditions.every((c) => isRecord(c) && (!('conditions' in c) || isGroupShape(c)));

/**
 * The filter targets a document's steps run on, by step id: TargetSection's
 * target, as compiled into each step, or one typed on the Document tab.
 */
function documentFilterTargets(doc: unknown): Array<{ stepId: unknown; target: DeploymentTargetConfig }> {
  const steps = isRecord(doc) ? doc.steps : undefined;
  if (!Array.isArray(steps)) return [];
  const targets: Array<{ stepId: unknown; target: DeploymentTargetConfig }> = [];
  for (const step of steps) {
    if (!isRecord(step)) continue;
    const target = isRecord(step.input) ? step.input.target : undefined;
    if (!isRecord(target) || target.type !== 'filter') continue;
    if (target.filter === undefined || isGroupShape(target.filter)) {
      targets.push({ stepId: step.id, target: target as unknown as DeploymentTargetConfig });
    }
  }
  return targets;
}

/**
 * Why the document's filter target cannot be saved (#14360), or null. A
 * filter left exactly as the stored flow had it on the same step (by id)
 * saves as it is; copied or moved to another step, it is read afresh. A value
 * that is one flow template counts as complete: the run renders it.
 */
function documentTargetFilterError(doc: unknown, baseline: unknown): string | null {
  const opened = documentFilterTargets(baseline);
  for (const { stepId, target } of documentFilterTargets(doc)) {
    const sameStep = opened.find((o) => o.stepId === stepId)?.target ?? null;
    const message = targetFilterError(target, sameStep, { templateValues: true });
    if (message) return message;
  }
  return null;
}

/** The target is chosen again when the flow gets another owner; never "all devices" by itself. */
const withoutOrgBoundTarget = (v: FlowFormValues): FlowFormValues =>
  v.target.kind === 'target' && targetIsOrgBound(v.target.target) ? { ...v, target: { kind: 'unset' } } : v;

/** The form for another organization: what belongs to a different one is taken out, and the person chooses again. */
function forOrganization(v: FlowFormValues, orgId: string): FlowFormValues {
  const foreign = (id: string) => (flowLookupOwner(id) ?? orgId) !== orgId;
  const actions = v.actions.map((action) => {
    if (action.type === 'run_script' && foreign(action.scriptId)) {
      const { parameters: _drop, ...rest } = action; // the answers to that script's questions
      return { ...rest, scriptId: '' };
    }
    return action.type === 'notify' && foreign(action.channelId) ? { ...action, channelId: '' } : action;
  });
  let { onFailure } = v;
  if (onFailure.mode === 'notify' && onFailure.channelIds.some(foreign)) {
    onFailure = { ...onFailure, channelIds: onFailure.channelIds.filter((id) => !foreign(id)) };
  }
  const next = withoutOrgBoundTarget(v);
  return next === v && onFailure === v.onFailure && actions.every((action, i) => action === v.actions[i]) ? v : { ...next, actions, onFailure };
}

/**
 * The owner decides what the form may hold: a partner-wide flow cannot target
 * an organization's devices or groups, and only a partner-wide webhook names
 * an organization resolver. Drops what the new owner cannot keep.
 */
function withOwner(state: EditorState, next: FlowOwner): EditorState {
  const now = withTabSwitch(state);
  const v = now.formValues;
  if (!v) return state;
  // Unset, never "all devices": the person chooses again (Save is held until they do).
  let values = withoutOrgBoundTarget(v);
  if (next === 'organization' && values.triggers.some((tr) => tr.kind === 'webhook' && tr.orgResolver)) {
    values = {
      ...values,
      triggers: values.triggers.map((tr) => {
        if (tr.kind !== 'webhook' || !tr.orgResolver) return tr;
        const { orgResolver: _drop, ...rest } = tr;
        return rest;
      }),
    };
  }
  return values === v ? state : withFormValues(now, values);
}

/** The per-run ceilings the editor states at save (FLEET_MAX_TARGETS, FLOW_RUN_LIMITS.notifyPerRunMax). */
const MAX_TARGET_DEVICES = 500;
const MAX_NOTICES_PER_RUN = 20;
/** The server's EVENT_RUNS_PER_MINUTE (apps/api/src/services/flows/quietPeriod.ts), which no shared package exports. */
const EVENT_RUNS_PER_MINUTE = 60;

type SaveError =
  | { kind: 'conflict' }
  | { kind: 'invalid'; validation: FlowValidationResult | null; text: string }
  | { kind: 'code'; code: string; message?: string };

type Pending = 'save' | 'enable';

const NO_FAILED_LISTS: FailedLists = { scripts: false, channels: false, target: false };

const TAB_PREFIX = 'flow-editor-tab-';

interface Loaded {
  flow: FlowDetailDto | null;
  /** The definition last loaded or saved: "unchanged" is measured against it. */
  baseline: unknown;
  version: number | null;
  validation: FlowValidationResult | null;
}

const tabOf = (hash: string): EditorTab | undefined => (parseHashGrammar(hash, EDITOR_TABS).tab as EditorTab | null) ?? undefined;

/** The field for the time of the first trigger (`FlowTriggerList` in the form). */
const TIME_FIELD_ID = 'flow-form-trigger-0-cron';

function errorBody(err: ActionError): { error?: string; message?: string; validation?: FlowValidationResult } {
  const body = err.body;
  return body && typeof body === 'object' ? (body as { error?: string; message?: string; validation?: FlowValidationResult }) : {};
}

/**
 * The manual flow editor (flows completion W01e, #12438) at `/flows/new` and
 * `/flows/:id/edit`: a guided form and a JSON Document tab over one document.
 *
 * - A stored document the form cannot rebuild exactly opens read-only in the
 *   form, with the Document tab as the edit surface (nothing is dropped).
 * - Saves send `expectedVersion`; a 409 keeps the unsaved document and offers
 *   a reload. An unchanged document is never PUT: a draft save bumps the
 *   version, which invalidates a webhook secret minted for the older draft.
 * - Save and enable re-fetches the flow before opening the enable dialog,
 *   because only `GET /flows/:id` computes pre-approval eligibility.
 * - Webhook flows are saved here and enabled from the flow's Webhook tab,
 *   after the secret is created.
 * - `/flows/new#from=@<key>` opens a new flow with the choice of a run dialog
 *   filled in (#15671). Each change goes back to that entry, so a reload, Back
 *   and Forward show it as it was left. Nothing is saved before a press on Save.
 */
export default function FlowEditorPage({ flowId }: { flowId?: string }) {
  usePageHistory();
  const { t } = useTranslation('flows');
  const { view, onPhase } = useFlowPrefillEntry(flowId === undefined);
  const { enabled } = useFlowsGate();
  const entry = view.status === 'open' ? view.entry : undefined;
  // Another entry, or another person, is another editor: nothing typed for the one before stays.
  const editorKey = entry ? `${entry.key}:${entry.userId}`
    : view.status === 'gone' ? view.key
      : view.status === 'stored' ? `${view.flowId}:${view.userId}` : 'blank';
  return (
    <StateRegion label={t('flowRecord.object')}>
      {view.status === 'reading' && enabled ? (
        <RecordState id="new" object={t('flowRecord.object')} home={{ href: '/flows', label: t('detail.back') }} status="loading" testId="flow" />
      ) : (
        <FlowEditor key={editorKey} flowId={view.status === 'stored' ? view.flowId : flowId} entry={entry} entryGone={view.status === 'gone'} onPhase={onPhase} />
      )}
    </StateRegion>
  );
}

interface FlowEditorProps {
  flowId?: string;
  /** What a run dialog filled in. Read once: the editor mounts with it. */
  entry?: OpenedFlowPrefill;
  /** The address names such a choice, and it is not there. */
  entryGone: boolean;
  /** How far the create of a new flow is, with its id once the address is the one of that flow. */
  onPhase: (phase: NewFlowPhase, addressOf?: string) => void;
}

function FlowEditor({ flowId: initialFlowId, entry, entryGone, onPhase }: FlowEditorProps) {
  const { t } = useTranslation(['flows', 'scripts', 'scriptSchedule']);
  const { enabled } = useFlowsGate();
  const { can } = usePermissions();
  // Undefined: not known yet.
  const mayManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide);
  const canManagePartnerWide = mayManagePartnerWide === true;
  const mayChangeFlow = useMayChangeFlow();
  const jwt = useJwtClaims();
  const organizations = useOrgStore((s) => s.organizations);

  // Set once a new flow is created in place (Save and enable), so a later save updates it.
  const [flowId, setFlowId] = useState<string | undefined>(initialFlowId);
  const isNew = flowId === undefined;
  const defaultTimezone = useDefaultTimezone(isNew && !entry);
  const [status, setStatus] = useState<'loading' | 'ready' | LoadError>(isNew ? 'ready' : 'loading');
  const [loadedState, setLoadedState] = useState<Loaded>({ flow: null, baseline: null, version: null, validation: null });
  const [editor, setEditor] = useState<EditorState | null>(() => {
    if (!isNew) return null;
    if (entry?.draft) return editorFromText(entry.draft.text);
    return editorFromValues(entry ? flowValuesFromPrefill(entry.prefill, entry.timezone) : newFlowValues(defaultTimezone));
  });
  const [reloadSeq, setReloadSeq] = useState(0);
  const [tab, setTab] = useHashState<EditorTab>('form', tabOf);

  const viewerScope = jwt.status === 'resolved' ? jwt.claims.scope : null;
  // A new flow belongs to the organization in view when the page opened, or to the one chosen in the form.
  // One filled in from a run dialog belongs to the owner in its entry, never to the header's: `null` asks again.
  const openedOwner = entry && (entry.draft ? entry.draft.owner : entry.prefill.owner);
  const openedOrgId = openedOwner && (openedOwner.scope === 'organization' ? openedOwner.orgId : null);
  const ownOrgOnly = viewerScope === 'organization';
  const knownOrg = useNewRecordOrg(ownOrgOnly, openedOrgId);
  // "All organizations" only when the person chooses it. Null: who the flow is for is not known yet.
  const [initialOwner, setInitialOwner] = useState<FlowOwner | null>(openedOwner === undefined ? null : openedOwner?.scope ?? 'organization');
  const [chosenOwner, setChosenOwner] = useState(initialOwner);
  // The partner was chosen, and the right to choose it was lost: who the flow is for is asked again.
  const [orgAskedAgain, setOrgAskedAgain] = useState(false);
  // The same while that right is not there or not known yet. The choice is kept until it is known.
  const partnerHeld = chosenOwner === 'partner' && !canManagePartnerWide;
  // In both cases no organization takes the place of the partner without the person.
  const newOrg: NewRecordOrg = (partnerHeld || orgAskedAgain) && !ownOrgOnly
    ? { ...knownOrg, orgId: null, name: '', asks: true, openedForOrg: false, chosen: false, elsewhere: false, listOrg: null }
    : knownOrg;
  const newOrgId = newOrg.orgId;
  // The partner only for a person with that right, also when an entry names it: anyone else is asked for an organization.
  const owner = partnerHeld
    ? 'organization'
    : chosenOwner ?? (canManagePartnerWide && !newOrg.openedForOrg ? null : 'organization');
  // Nobody is chosen yet for whom the flow is.
  const ownerUnset = isNew && (owner === null || (owner === 'organization' && newOrg.asks && newOrgId === null));
  // The lists of the form that could not be read.
  const [failedLists, setFailedLists] = useState<FailedLists>(NO_FAILED_LISTS);
  const onListsFailedChange = useCallback((_failed: boolean, lists: FailedLists) => setFailedLists(lists), []);
  const [listsKey, setListsKey] = useState(0);

  // A new flow shows no validation issues until the person edits or presses Save.
  const [touched, setTouched] = useState(entry?.draft?.edited === true);
  // Whether the document has been edited (Save pressed on an untouched form does not count).
  const [edited, setEdited] = useState(entry?.draft?.edited === true);
  const [saving, setSaving] = useState(false);
  // Held across a whole Save / Save-and-enable, including the navigation or reload that follows a create.
  const [busy, setBusy] = useState(false);
  // Set the moment a create succeeds: this page never POSTs a second flow.
  const createdIdRef = useRef<string | null>(null);
  // An answer that comes after this editor went away says nothing about the one in its place.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      onPhase('open');
    };
  }, [onPhase]);
  // The page to go to after a create. Followed in an effect, so that the unsaved-edits guard has let go by then.
  const [leaveTo, setLeaveTo] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<SaveError | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  // Save on a document as it is stored sends nothing, and says so.
  const [nothingToSave, setNothingToSave] = useState(false);
  // Why Save refused the target's filter (#14360); cleared on the next edit.
  const [targetFilterMessage, setTargetFilterMessage] = useState<string | null>(null);
  // Save was held because the triggers list marks a trigger or the quiet period invalid; cleared on the next edit.
  const [triggersInvalid, setTriggersInvalid] = useState(false);
  // Save was held because no devices are chosen for the script or alert actions (#14538 review); cleared on the next edit.
  const [targetUnsetHeld, setTargetUnsetHeld] = useState(false);
  // Save was held because it is not chosen who a new flow is for; cleared on a choice.
  const [ownerUnsetHeld, setOwnerUnsetHeld] = useState(false);
  // Parameter names as typed that the document does not hold: kept here, as the form goes away with its tab.
  const [typedNames, setTypedNames] = useState<readonly TypedNames[]>([]);
  // A parameter name typed in the form is refused, so the document does not hold it.
  const [namesHeld, setNamesHeld] = useState(false);
  // Save, or the way to the other tab, was held because of it.
  const [namesAsked, setNamesAsked] = useState(false);
  if (namesAsked && !namesHeld) setNamesAsked(false);
  // The stored document took the place of the one in the form: nothing typed there belongs to it.
  const [formKey, setFormKey] = useState(0);
  const ownerRef = useRef<HTMLInputElement>(null);
  const orgRef = useRef<HTMLSelectElement>(null);
  const [savedThisSession, setSavedThisSession] = useState(false);
  const [secretInvalidated, setSecretInvalidated] = useState(false);
  const [enableTarget, setEnableTarget] = useState<{ flow: FlowDetailDto; validation: FlowValidationResult } | null>(null);
  const [shadowPending, setShadowPending] = useState<Pending | null>(null);
  const [shadowAcknowledged, setShadowAcknowledged] = useState(false);
  const [disableOpen, setDisableOpen] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const ownerChange = useOwnerChangeQuestion();

  const openTab = (id: EditorTab) => {
    window.location.hash = hashWithTab(window.location.hash, id);
    setTab(id);
  };

  // True only of the document that Save was pressed on, not after an edit, also one taken back, or a reload.
  useEffect(() => setNothingToSave(false), [editor?.text, loadedState.flow]);

  // Load (and Reload, after a conflict or a disable): replaces the document with the stored one.
  useEffect(() => {
    if (!enabled || flowId === undefined) return;
    let cancelled = false;
    getFlow(flowId)
      .then(({ flow, validation }) => {
        if (cancelled) return;
        const next = editorFromDocument(flow.definition);
        setLoadedState({ flow, baseline: flow.definition, version: flow.definitionVersion, validation });
        setEditor(next);
        setFormKey((n) => n + 1);
        setTypedNames([]);
        setNamesHeld(false);
        setSaveError(null);
        setTargetFilterMessage(null);
        setTargetUnsetHeld(false);
        setStatus('ready');
        if (next.formValues === null) openTab('document');
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const failure = loadErrorFromThrown(err);
        if (failure) setStatus(failure); // none: the session ended, and the auth redirect handles it
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, flowId, reloadSeq]);

  // The Form tab re-reads the document whenever it becomes active.
  useEffect(() => {
    if (tab === 'form') setEditor((e) => (e ? withTabSwitch(e) : e));
  }, [tab]);

  const { flow, baseline, version } = loadedState;
  const parsed = useMemo(() => (editor ? parseDocumentText(editor.text) : null), [editor]);
  const parsedDoc = parsed?.ok ? parsed.value : null;
  // The last text that was JSON, so that the first-save line does not come and go while someone types.
  const [lastParsedDoc, setLastParsedDoc] = useState<unknown>(parsedDoc);
  if (parsed?.ok && parsed.value !== lastParsedDoc) setLastParsedDoc(parsed.value);
  // While the header shows another organization, Save waits for each list that the flow uses.
  const listsFailed = useMemo(() => {
    const uses = (is: (tool: string) => boolean) => stepsToShow(lastParsedDoc).some((step) => is(step.tool));
    return failedLists.target
      || (failedLists.scripts && uses((tool) => SCRIPT_TOOLS.has(tool)))
      || (failedLists.channels && uses((tool) => tool === 'notify'));
  }, [failedLists, lastParsedDoc]);
  const listsBlocked = isNew && owner === 'organization' && newOrg.elsewhere && listsFailed;
  const partnerWide = isNew ? owner === 'partner' : flow?.ownerScope === 'partner';
  const ownerBody = isNew
    ? owner === 'partner'
      ? { ownerScope: 'partner' as const }
      : newOrgId ? { orgId: newOrgId } : {}
    : {};
  // Nothing to check against until the flow's organization is known.
  const live = useFlowValidation(ownerUnset ? null : parsedDoc, ownerBody, flowId);

  // A new flow is unsaved work once it differs from the form it opened with, or did so before a reload.
  const [openedText, setOpenedText] = useState(editor?.text);
  // The partner's zone is read after the form opened: only a form nobody has edited takes it.
  // A filled-in one has its zone already.
  useEffect(() => {
    if (!isNew || entry || edited || editor?.text !== openedText) return;
    const next = editorFromValues(newFlowValues(defaultTimezone));
    if (next.text === openedText) return;
    setEditor(next);
    setOpenedText(next.text);
  }, [defaultTimezone]);
  const unsaved = isNew
    ? entry?.draft?.edited === true || (edited && editor?.text !== openedText)
      || (chosenOwner !== initialOwner && !(chosenOwner === 'organization' && newOrg.openedForOrg)) || newOrg.chosen
    : edited && !sameFlowDocument(parsedDoc, baseline);
  // A filled-in flow that is being created: the entry is still there, so whoever left now could make a second one from it.
  const storing = isNew && saving && entry !== undefined;
  useUnsavedGuard((unsaved || namesHeld || storing) && leaveTo === null, t('scripts:scriptForm.unsavedConfirm'));
  // Chosen in the form, or found by the header after the page opened: devices, groups, scripts
  // and channels of a different organization are chosen again.
  // A filled-in target belongs to the owner of the entry, so it is measured against that one.
  const formOrg = useRef(entry ? openedOrgId : newOrgId);
  useEffect(() => {
    if (partnerHeld && !ownOrgOnly) return; // not known yet, so nothing is dropped
    if (formOrg.current === newOrgId) return;
    formOrg.current = newOrgId;
    if (!isNew || newOrgId === null) return;
    setOwnerUnsetHeld(false);
    setEditor((e) => {
      // From the text as it stands now: the document may have been edited since the form was last read.
      const now = e && withTabSwitch(e);
      if (!now?.formValues) return e;
      const values = forOrganization(now.formValues, newOrgId);
      return values === now.formValues ? e : withFormValues(now, values);
    });
  }, [isNew, newOrgId, partnerHeld, ownOrgOnly]);

  // The right for the partner is known, and it is not there: what belongs to the partner goes, as in any
  // change of owner, and the person is asked. Not their edit, so it is no unsaved work by itself.
  const partnerLost = isNew && !busy && partnerHeld && mayManagePartnerWide === false;
  useEffect(() => {
    if (!partnerLost) return;
    setInitialOwner((initial) => (initial === 'partner' ? 'organization' : initial));
    setChosenOwner('organization');
    setOrgAskedAgain(true);
    setEditor((e) => e && withOwner(e, 'organization'));
  }, [partnerLost]);

  // Each change goes back to the entry, so that a reload shows it. A refused write is not the person's problem.
  const entryOwner: FlowPrefillOwner | null = owner === 'partner' || (partnerHeld && !ownOrgOnly)
    ? { scope: 'partner' }
    : owner === 'organization' && newOrgId ? { scope: 'organization', orgId: newOrgId } : null;
  const draftNow = entry && isNew && editor ? JSON.stringify({ text: editor.text, owner: entryOwner, edited: unsaved }) : null;
  const storedDraft = useRef(draftNow);
  useEffect(() => {
    if (!entry || draftNow === null || draftNow === storedDraft.current || createdIdRef.current !== null) return;
    storedDraft.current = draftNow;
    updateFlowPrefill(entry.key, entry.userId, { draft: JSON.parse(draftNow) });
  }, [entry, draftNow]);

  // The time is what is left to choose: the focus starts there, once, unless the person has begun or is elsewhere.
  const focusTime = useRef(entry !== undefined && entry.draft?.edited !== true);
  useEffect(() => {
    if (!focusTime.current) return;
    const field = document.getElementById(TIME_FIELD_ID);
    const elsewhere = document.activeElement !== null && document.activeElement !== document.body;
    if (tabOf(window.location.hash) === 'document' || elsewhere) focusTime.current = false;
    else if (field && !field.matches(':disabled')) {
      focusTime.current = false;
      // No further than the field needs, so that what stands above the form stays in view.
      field.focus({ preventScroll: true });
      field.scrollIntoView?.({ block: 'nearest' });
    }
  });

  useEffect(() => {
    if (leaveTo === null) return;
    // The entry in the address is gone: the stored flow takes its place in the history.
    void (entry ? navigateTo(leaveTo, { replace: true }) : navigateTo(leaveTo));
  }, [leaveTo, entry]);

  if (!enabled) return <FlowsUnavailable />;
  if (status !== 'ready' || !editor || !parsed) {
    const refused = typeof status === 'object' && status.kind === 'forbidden';
    return (
      <RecordState
        id={flowId ?? 'new'}
        object={t('flowRecord.object')}
        home={{ href: '/flows', label: t('detail.back') }}
        copy={{ errorTitle: t('errors.loadFailed') }}
        status={status}
        onRetry={refused ? undefined : () => { setStatus('loading'); setReloadSeq((n) => n + 1); }}
        testId="flow"
      />
    );
  }

  const canWrite = can('automations', 'write');
  const isEnabledFlow = flow?.status === 'enabled';
  // A partner-wide flow is edited only by a partner/system viewer who may manage
  // partner-wide state; the API answers an org token with a 404 (FlowDetailPage hides Edit the same way).
  const ownerAllowsChange = flow === null || mayChangeFlow(flow);
  const editable = canWrite && (isNew || (flow !== null && isEditableStatus(flow.status) && ownerAllowsChange));
  // Held while a new flow is created: the page then opens the stored flow, without what was typed meanwhile.
  const readOnly = !editable || (isNew && busy);
  const triggerFields = parsedDoc && typeof parsedDoc === 'object' ? (parsedDoc as { trigger?: { type?: unknown }; triggers?: unknown }) : {};
  const isWebhook = Array.isArray(triggerFields.triggers)
    ? triggerFields.triggers.some((trigger: { kind?: unknown } | null) => trigger?.kind === 'webhook')
    : triggerFields.trigger?.type === 'webhook';
  const dirty = isNew || !sameFlowDocument(parsedDoc, baseline);
  const isShadow = flow?.convertedFrom?.state === 'shadow';
  // The first save of a version 1 flow stores it as version 2: say what that adds (#13824).
  // A flow moved back to its job gains neither: the server starts no run of it, whatever its version.
  const addition = flow?.convertedFrom?.state === 'reverted' ? null : firstSaveAddition(baseline, lastParsedDoc);
  const firstSaveNotice = addition && t(/* i18n-dynamic */ `flowEditor.firstSave.${addition}`, { runs: EVENT_RUNS_PER_MINUTE });
  // The shadow question shows it, until that question is answered and its save has failed.
  const noticeInQuestion = isShadow && (!shadowAcknowledged || busy);

  const saveValidation = saveError?.kind === 'invalid' && saveError.text === editor.text ? saveError.validation : null;
  // After a failed validate, the loaded document's issues no longer describe the text: show none.
  const validation = saveValidation ?? (live.error ? null : (live.validation ?? loadedState.validation));
  const issues = (isNew && !touched) || ownerUnset ? [] : (validation?.issues ?? []);

  const stepsForList = stepsToShow(parsedDoc);

  /** Save the document as it is (form-compiled or typed). Returns the saved flow, or null on failure. */
  const persist = async (): Promise<{ flow: FlowDetailDto; created: boolean; unchanged?: true } | null> => {
    if (!parsed.ok) return null;
    if (isNew && createdIdRef.current !== null) return null;
    const document = parsed.value as Record<string, unknown>;
    const sentText = editor.text;
    setNothingToSave(false);
    if (!isNew && flow && !dirty) return { flow, created: false, unchanged: true };
    setSaving(true);
    setSaveError(null);
    setSavedNotice(false);
    try {
      if (isNew) {
        onPhase('saving');
        const res = await createFlowDraft({ document, ...ownerBody });
        createdIdRef.current = res.flow.id;
        if (mounted.current) onPhase('stored');
        if (entry) dropFlowPrefill(entry.key);
        return { flow: res.flow, created: true };
      }
      const res = await updateFlowDraft(flowId as string, { document, expectedVersion: version as number });
      setLoadedState({ flow: res.flow, baseline: res.flow.definition, version: res.flow.definitionVersion, validation: res.validation });
      // The server minted ids for triggers sent without one: adopt the stored document so the next Save sees no change.
      setEditor((e) => (e ? withSavedDocument(e, sentText, res.flow.definition) : e));
      return { flow: res.flow, created: false };
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return null; // auth redirect handles it
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('errors.saveFailed') });
        return null;
      }
      const body = errorBody(err);
      // The same token order runAction's suppression uses (`code`, then `error`).
      const code = err.code ?? body.error;
      if (code === 'version_conflict') setSaveError({ kind: 'conflict' });
      else if (err.status === 422 && code === 'invalid') setSaveError({ kind: 'invalid', validation: body.validation ?? null, text: editor.text });
      else if (isDraftInlineFailure(err.status, code)) {
        // Not toasted by the client (see api.ts): say it here. `err.message` is
        // runAction's message, already mapped to copy for the known tokens.
        setSaveError({ kind: 'code', code: code ?? 'unknown', message: body.message ?? err.message });
      }
      // Anything else was toasted by runAction.
      return null;
    } finally {
      setSaving(false);
      if (mounted.current && createdIdRef.current === null) onPhase('open');
    }
  };

  const runSave = async () => {
    setBusy(true);
    const result = await persist();
    if (!mounted.current) return;
    if (result?.created) {
      // Leaving for the edit page: stay busy so a second click cannot act meanwhile.
      setLeaveTo(`/flows/${result.flow.id}/edit`);
      return;
    }
    setBusy(false);
    if (!result) return;
    if (result.unchanged) {
      setSavedNotice(false);
      setNothingToSave(true);
      return;
    }
    setSavedNotice(true);
    setSavedThisSession(true);
  };

  const runSaveAndEnable = async () => {
    setBusy(true);
    const result = await persist();
    if (!mounted.current) return; // the page is about something else, or another person's
    if (!result) {
      setBusy(false);
      return;
    }
    try {
      // The save response carries no pre-approval eligibility; only GET computes it.
      const fresh = await getFlow(result.flow.id);
      if (!mounted.current) return;
      if (result.created) {
        replaceUrl(`/flows/${result.flow.id}/edit`);
        onPhase('stored', result.flow.id);
        setFlowId(result.flow.id);
        setEdited(false); // the document as it was sent is stored
      }
      setEnableTarget(fresh);
    } catch (err) {
      if (!mounted.current || (err instanceof ActionError && err.status === 401)) return;
      // The save itself succeeded (and was toasted); only opening the dialog failed.
      console.error('[FlowEditorPage] could not reload the flow to open the enable dialog', err);
      showToast({ type: 'error', message: result.unchanged ? t('flowEditor.enableNotOpened') : t('flowEditor.enableOpenFailed') });
      if (result.created) {
        setLeaveTo(`/flows/${result.flow.id}/edit`);
        return; // leaving: stay busy
      }
      if (!result.unchanged) {
        setSavedNotice(true);
        setSavedThisSession(true);
      }
    }
    setBusy(false);
  };

  const start = (action: Pending) => {
    if (ownerUnset) {
      setTouched(true);
      setOwnerUnsetHeld(true);
      (owner === null ? ownerRef : orgRef).current?.focus();
      return;
    }
    if (listsBlocked) return; // the page says why, with Retry
    // The field says which name; saving would store the name before it, unseen.
    if (namesHeld) {
      setNamesAsked(true);
      if (tab !== 'form') openTab('form');
      return;
    }
    // The form produced the text being saved and its triggers list shows a blocking issue: the inline
    // message says what to fix, so do not send a document the server will refuse.
    const fromForm = editor.formValues !== null && editor.formText === editor.text;
    if (fromForm && editor.formValues && hasBlockingTriggerIssue('flow', editor.formValues.triggers, editor.formValues.quietPeriodMinutes)) {
      setTouched(true);
      setTriggersInvalid(true);
      return;
    }
    // No devices chosen (a trigger edit or an owner change left the target unset): the person must
    // choose in the Devices section. Never sent, so the API never sees a flow that names no devices.
    if (fromForm && editor.formValues && formNeedsTarget(editor.formValues)) {
      setTouched(true);
      setTargetUnsetHeld(true);
      // The Devices section is on the Form tab: bring the person to it.
      if (tab !== 'form') openTab('form');
      return;
    }
    if (isNew && !edited) {
      setTouched(true);
      // Never edited and already known invalid: show the issues instead of sending a doomed create.
      if (live.validation?.valid === false) return;
    }
    // A filter target needs complete conditions; one left as the stored flow had it saves as it is.
    const message = parsed.ok ? documentTargetFilterError(parsed.value, isNew ? null : baseline) : null;
    setTargetFilterMessage(message);
    if (message) return;
    if (isShadow && dirty && !shadowAcknowledged) {
      setShadowPending(action);
      return;
    }
    void (action === 'save' ? runSave() : runSaveAndEnable());
  };

  const onEnabled = (result: EnableFlowResult) => {
    const id = enableTarget?.flow.id ?? flowId;
    setEnableTarget(null);
    if (result.webhookSecretInvalidated === true) {
      setSecretInvalidated(true);
      setReloadSeq((n) => n + 1);
      return;
    }
    if (id) void navigateTo(`/flows/${id}`);
  };

  const confirmDisable = async () => {
    if (disabling || !flowId) return;
    setDisabling(true);
    try {
      await disableFlow(flowId);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('errors.disableFailed') }); // ActionError already toasted
    } finally {
      setDisabling(false);
      setDisableOpen(false);
      setReloadSeq((n) => n + 1);
    }
  };

  /** Whether the target names devices, groups or sites that another owner cannot keep. */
  const hasOrgPicks = () => {
    const target = withTabSwitch(editor).formValues?.target;
    return target?.kind === 'target' && targetHasOrgPicks(target.target);
  };
  const askThenChange = (change: () => void) => ownerChange.guard(hasOrgPicks(), change);

  const changeOwner = (next: FlowOwner) => {
    if (hasOrgPicks()) setEdited(true); // the devices go, also when the owner is changed back
    setChosenOwner(next);
    setOwnerUnsetHeld(false);
    setEditor((e) => e && withOwner(e, next));
  };

  const onFormChange = (values: FlowFormValues) => {
    setSavedNotice(false);
    setTargetFilterMessage(null);
    setTriggersInvalid(false);
    setTargetUnsetHeld(false);
    setTouched(true);
    setEdited(true);
    setEditor((e) => (e ? withFormValues(e, values) : e));
  };
  const onTextChange = (text: string) => {
    if (namesHeld) return;
    setSavedNotice(false);
    setTargetFilterMessage(null);
    setTriggersInvalid(false);
    setTargetUnsetHeld(false);
    setTouched(true);
    setEdited(true);
    setEditor((e) => (e ? withText(e, text) : e));
  };

  const savedFlowId = flow?.id ?? flowId;
  const showWebhookNext = isWebhook && !isNew && savedFlowId !== undefined && editable
    && (savedThisSession || (flow?.webhook?.secretFingerprint ?? null) === null);

  return (
    <div className="space-y-6 p-4" data-testid="flow-editor">
      <a
        className="text-sm text-primary hover:underline"
        href={savedFlowId ? `/flows/${savedFlowId}` : (entry ? returnAddress(entry.prefill.from, entry.key) : '/flows')}
        onClick={(event) => claimSamePageHashClick(event)}
        data-testid="flow-editor-back"
      >
        {savedFlowId ? t('flowEditor.backToFlow') : entry ? t('scriptSchedule:back') : t('detail.back')}
      </a>

      <PageHeader
        title={isNew ? t('flowEditor.titleNew') : t('flowEditor.titleEdit', { name: flow?.name ?? '' })}
        headingTestId="flow-editor-title"
        badge={!isNew && flow && <ScriptScope orgId={flow.orgId} partnerId={flow.partnerId} isSystem={false} />}
        description={t('flowEditor.subtitle')}
      />

      {isNew && entry && <FlowPrefillNotice prefill={entry.prefill} canSave={editable} />}
      {isNew && entryGone && <FlowPrefillGone />}

      {isShadow && (
        <p role="status" className="max-w-2xl text-sm text-muted-foreground" data-testid="flow-editor-shadow-line">
          {t('flowEditor.shadowLine')}
        </p>
      )}

      {isNew && (canManagePartnerWide || newOrg.asks) && (
        <FlowOwnerSection
          owner={owner}
          onOwnerChange={(next) => askThenChange(() => changeOwner(next))}
          canOwnPartnerWide={canManagePartnerWide}
          org={{ ...newOrg, choose: (id) => askThenChange(() => {
            // The person chose an organization: the partner is not taken once the right for it is known.
            if (chosenOwner === 'partner') changeOwner('organization');
            setOrgAskedAgain(false);
            newOrg.choose(id);
          }) }}
          unsetHeld={ownerUnsetHeld}
          ownerRef={ownerRef}
          orgRef={orgRef}
          disabled={readOnly}
        />
      )}

      {ownerChange.question}

      {isEnabledFlow && (
        <div role="status" className="flex flex-wrap items-center gap-3 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200" data-testid="flow-editor-enabled-readonly">
          <span>{t('flowEditor.enabledReadOnly')}</span>
          {canWrite && ownerAllowsChange && (
            <button type="button" className="rounded border border-current px-2 py-0.5 text-xs" data-testid="flow-editor-disable-and-edit" onClick={() => setDisableOpen(true)}>
              {t('flowEditor.disableAndEdit')}
            </button>
          )}
        </div>
      )}

      {secretInvalidated && savedFlowId && (
        <div role="status" className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200" data-testid="flow-editor-webhook-secret-invalidated">
          <span>{t('enable.webhookSecretInvalidated')}</span>{' '}
          <a className="font-medium underline" href={`/flows/${savedFlowId}#webhook`}>{t('flowEditor.webhookTabLink')}</a>
        </div>
      )}

      <div data-testid="flow-editor-tabs">
        <OverflowTabs
          tabs={EDITOR_TABS.map((id) => ({ id, label: id === 'form' ? t('flowEditor.tabs.form') : t('flowEditor.tabs.document'), icon: null }))}
          activeTab={tab}
          onTabChange={(id) => {
            // The Document tab would show the name before the refused one.
            if (id !== 'form' && namesHeld) setNamesAsked(true);
            else openTab(id as EditorTab);
          }}
          ariaLabel={t('flowEditor.tabs.label')}
          testIdPrefix={TAB_PREFIX}
          alwaysScroll
        />
      </div>

      <div role="tabpanel" id={overflowPanelId(tab, TAB_PREFIX)} aria-labelledby={overflowTabId(tab, TAB_PREFIX)}>
      {tab === 'document' ? (
        <div className="space-y-4">
        {/* Back opens this tab too. The text still has the name before the refused one, so it waits as well. */}
        {namesHeld && (
          <p role="status" className="rounded border border-amber-500/40 bg-amber-500/10 p-3 text-sm" data-testid="flow-editor-names-document">
            {t('flowEditor.parameterNamesDocument')}
          </p>
        )}
        <FlowDocumentTab
          text={editor.text}
          onChange={onTextChange}
          issues={issues}
          parseError={parsed.ok ? null : parsed.error}
          readOnly={readOnly || namesHeld}
          hideNoIssues={targetFilterMessage !== null}
        />
        </div>
      ) : editor.formValues ? (
        <div className="space-y-6">
          <FlowFormView
            key={`${listsKey}-${formKey}`}
            values={editor.formValues}
            onChange={onFormChange}
            partnerWide={partnerWide}
            issues={issues}
            readOnly={readOnly}
            orgId={partnerWide ? undefined : (flow?.orgId ?? newOrgId ?? undefined)}
            orgName={organizations.length > 1 ? (id) => organizations.find((org) => org.id === id)?.name : undefined}
            onListsFailedChange={onListsFailedChange}
            typedNames={typedNames}
            onTypedNamesChange={setTypedNames}
            onNamesHeldChange={setNamesHeld}
          />
          <FlowIssuesPanel issues={issues} hideNone={targetFilterMessage !== null} />
        </div>
      ) : (
        <div className="space-y-4">
          <p role="status" className="rounded border border-amber-500/40 bg-amber-500/10 p-3 text-sm" data-testid="flow-editor-not-form-shaped">
            {t('flowEditor.notFormShaped')}{' '}
            <button type="button" className="font-medium text-primary hover:underline" onClick={() => openTab('document')}>
              {t('flowEditor.openDocument')}
            </button>
          </p>
          <FlowIssuesPanel issues={issues} hideNone={targetFilterMessage !== null} />
          {stepsForList.length > 0 && (
            <FlowStepList steps={stepsForList} summaries={validation?.steps ?? []} preApprovedStepIds={flow?.preApprovedStepIds ?? []} />
          )}
        </div>
      )}
      </div>

      {live.error && (
        <p className="text-sm text-destructive" data-testid="flow-editor-validate-error">{t('flowEditor.validateFailed', { message: live.error })}</p>
      )}

      {triggersInvalid && (
        <p role="alert" className="rounded border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive" data-testid="flow-editor-triggers-invalid">
          {t('flowEditor.triggersInvalid')}
        </p>
      )}

      {namesAsked && (
        <p role="alert" className="rounded border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive" data-testid="flow-editor-names-held">
          {t('flowEditor.parameterNames')}
        </p>
      )}

      {listsBlocked && (
        <NewRecordListsFailed
          org={newOrg}
          onRetry={() => {
            resetFlowLookups();
            setFailedLists(NO_FAILED_LISTS);
            setListsKey((n) => n + 1);
            openTab('form'); // the form is what reads them
          }}
        />
      )}

      {targetUnsetHeld && (
        <p role="alert" className="rounded border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive" data-testid="flow-editor-target-unset">
          {t('flowEditor.targetUnset')}
        </p>
      )}

      {targetFilterMessage && (
        <p role="alert" className="rounded border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive" data-testid="flow-editor-target-filter-incomplete">
          {targetFilterMessage}
        </p>
      )}

      {saveError && (
        <div role="alert" className="space-y-2 rounded border border-destructive/40 bg-destructive/10 p-3 text-sm" data-testid="flow-editor-save-error">
          {saveError.kind === 'conflict' && (
            <div className="flex flex-wrap items-center gap-2" data-testid="flow-editor-conflict">
              <span>{t('flowEditor.conflict')}</span>
              <button type="button" className="rounded border px-2 py-0.5 text-xs" data-testid="flow-editor-reload" onClick={() => setReloadSeq((n) => n + 1)}>
                {t('flowEditor.reload')}
              </button>
            </div>
          )}
          {saveError.kind === 'invalid' && <p data-testid="flow-editor-save-invalid">{t('flowEditor.saveInvalid')}</p>}
          {saveError.kind === 'code' && saveError.code === 'flow_not_draft' && (
            <p data-testid="flow-editor-error-flow_not_draft">{t('flowEditor.notDraft')}</p>
          )}
          {saveError.kind === 'code' && saveError.code === 'partner_wide_forbidden' && (
            <p data-testid="flow-editor-error-partner_wide_forbidden">{t('enable.partnerWideForbidden')}</p>
          )}
          {saveError.kind === 'code' && saveError.code !== 'flow_not_draft' && saveError.code !== 'partner_wide_forbidden' && (
            <p data-testid={`flow-editor-error-${saveError.code}`}>{saveError.message ?? t('errors.saveFailed')}</p>
          )}
        </div>
      )}

      {/* Always here, so that a screen reader reads the text when it appears. */}
      <div role="status" className={nothingToSave ? 'text-sm text-muted-foreground' : 'sr-only'} data-testid="flow-editor-unchanged-region">
        {nothingToSave && <p data-testid="flow-editor-unchanged">{t('flowEditor.nothingChanged')}</p>}
      </div>
      {savedNotice && !showWebhookNext && (
        <p role="status" className="text-sm text-muted-foreground" data-testid="flow-editor-saved">{flow?.status === 'draft' ? t('toast.draftSaved') : t('toast.saved')}</p>
      )}
      {showWebhookNext && (
        <p role="status" className="rounded border p-3 text-sm" data-testid="flow-editor-webhook-next">
          {t('flowEditor.webhookNext')}{' '}
          <a className="font-medium text-primary hover:underline" href={`/flows/${savedFlowId}#webhook`}>{t('flowEditor.webhookTabLink')}</a>
        </p>
      )}

      {editable && (
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
          <div className="min-w-64 flex-1 space-y-1">
            {/* Always here, so that a screen reader reads the notice when it appears; only read, not seen, where the question shows it. */}
            <div role="status" className={noticeInQuestion ? 'sr-only' : 'text-sm'} data-testid="flow-editor-first-save">
              {firstSaveNotice}
            </div>
            <p className="text-xs text-muted-foreground" data-testid="flow-editor-limits">
              {t('flowEditor.limits', { devices: MAX_TARGET_DEVICES, notices: MAX_NOTICES_PER_RUN, steps: FLOW_LIMITS.maxSteps })}
            </p>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              className="rounded border px-3 py-1.5 text-sm disabled:opacity-50"
              data-testid="flow-editor-save"
              disabled={saving || busy || !parsed.ok}
              onClick={() => start('save')}
            >
              {t('flowEditor.save')}
            </button>
            {/* A flow shadowing a job goes live only from the job's Switch; the server refuses any other enable. */}
            {!isWebhook && !isShadow && (
              <button
                type="button"
                className="rounded bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
                data-testid="flow-editor-save-enable"
                disabled={saving || busy || !parsed.ok}
                onClick={() => start('enable')}
              >
                {t('flowEditor.saveAndEnable')}
              </button>
            )}
          </div>
        </footer>
      )}

      {enableTarget && (
        <FlowEnableDialog
          open
          flow={enableTarget.flow}
          validation={enableTarget.validation}
          onClose={() => setEnableTarget(null)}
          onStale={() => {
            setEnableTarget(null);
            setReloadSeq((n) => n + 1);
          }}
          onEnabled={onEnabled}
        />
      )}
      <ConfirmDialog
        open={shadowPending !== null}
        onClose={() => setShadowPending(null)}
        onConfirm={() => {
          const action = shadowPending;
          setShadowPending(null);
          setShadowAcknowledged(true);
          if (action) void (action === 'save' ? runSave() : runSaveAndEnable());
        }}
        title={t('flowEditor.shadow.title')}
        message={(
          <>
            {t('flowEditor.shadow.message')}
            {firstSaveNotice && <span className="mt-2 block" data-testid="flow-editor-first-save-in-question">{firstSaveNotice}</span>}
          </>
        )}
        confirmLabel={t('flowEditor.save')}
        variant="warning"
        confirmTestId="flow-editor-shadow-confirm"
      />
      <ConfirmDialog
        open={disableOpen}
        onClose={() => setDisableOpen(false)}
        onConfirm={confirmDisable}
        title={t('disable.title', { count: 1 })}
        message={(
          <>
            {t('flowEditor.disableMessage')}
            {isWebhook && (
              <span className="mt-2 block" data-testid="flow-editor-disable-webhook-note">{t('flowEditor.disableWebhookNote')}</span>
            )}
          </>
        )}
        confirmLabel={t('flowEditor.disableAndEdit')}
        variant="warning"
        isLoading={disabling}
        confirmTestId="flow-editor-disable-confirm"
      />
    </div>
  );
}
