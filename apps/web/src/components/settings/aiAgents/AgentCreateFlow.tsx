import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AI_AGENT_KINDS, SUPPORTED_AGENT_MODES, type AiAgentDto } from '@breeze/shared';
import { fetchWithAuth } from '@/stores/auth';
import { handleActionError, runAction } from '@/lib/runAction';
import { loginPathWithNext } from '@/lib/authScope';
import { navigateTo } from '@/lib/navigation';
import { useOrgScope } from '@/hooks/useOrgScope';
import type { OwnerScope } from '@/hooks/useDefaultOwnerScope';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { useUnsavedGuard } from '../partnerSettings/useUnsavedGuard';
import SetupStepper from '../../setup/SetupStepper';
import { useAgentToolCatalog } from './useAgentToolCatalog';
import { useAgentFormLists } from './useAgentFormLists';
import {
  ALERT_SEVERITY_KINDS,
  authorizedScriptCountFor,
  buildAgentSaveBody,
  type Draft,
  draftChanged,
  draftFrom,
  firstFreeKind,
  freeKinds,
  toolCapabilitiesChosenToSend,
} from './agentDraft';
import { agentFriendlyError, agentSaveIssuesFromError } from './agentErrors';
import PurposeStep from './steps/PurposeStep';
import WhatItDoesStep from './steps/WhatItDoesStep';
import SafetyStep from './steps/SafetyStep';
import ReviewStep from './steps/ReviewStep';
import { useMayChange } from '../PermissionFieldset';

export interface AgentCreateFlowProps {
  /** Every agent visible to this session — same prop `AiAgentForm.tsx` takes,
   *  needed to compute which kinds are still free for the chosen owner. */
  agents: AiAgentDto[];
  /** Kinds that already have an active partner-wide baseline for this org's
   *  partner (#4170) — see `AiAgentForm.tsx`'s `partnerBaselineKinds` doc. */
  partnerBaselineKinds: Set<string>;
  /** Show the partner-wide vs org-owned selector (partner-scope sessions only). */
  showOwnerScope: boolean;
  defaultOwnerScope: OwnerScope;
  onCancel: () => void;
  onCreated: (agent: AiAgentDto) => void;
}

const STEP_KEYS = ['purpose', 'does', 'safety', 'review'] as const;
type StepKey = (typeof STEP_KEYS)[number];
// AI Suggested Fixes W2: a research draft (an org override of the built-in
// agent) has only a name and caps, so the flow collapses to two steps.
const RESEARCH_STEP_KEYS = ['purpose', 'review'] as const satisfies readonly StepKey[];
/** `AgentSummaryCard`'s `onEdit` names three of the four steps — "review" has
 *  no row that could ever link back to itself. */
type EditSection = 'purpose' | 'does' | 'safety';

/** The field that a refused "Next" goes to. The owner carries no mark of its own. */
const MARKED = '[aria-invalid="true"]';
/** With every kind taken, another owner is what can help, where one can be chosen. */
const OWNER = 'input[name="ai-agent-owner"]:checked';

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

/**
 * The four-step guided create flow (spec §4.6, Task 13 #5051): Purpose and
 * posture -> What it does -> Safety and oversight -> Review and create.
 * Renders full-width in place of the agents list while open. Owns ONE
 * `Draft` (the same shape `AiAgentForm.tsx`'s drawer edits) and builds its
 * `POST /ai/agents` body through the identical `buildAgentSaveBody` — the
 * two surfaces can never diverge on what an identical draft would submit.
 */
export default function AgentCreateFlow({
  agents,
  partnerBaselineKinds,
  showOwnerScope,
  defaultOwnerScope,
  onCancel,
  onCreated,
}: AgentCreateFlowProps) {
  const { t } = useTranslation('settings');
  const mayCreateForAll = useMayChange('ai_agents', 'write', { partnerWide: true });
  const orgScope = useOrgScope();

  const [draft, setDraft] = useState<Draft>(() => {
    // An org-only agent only ever OVERRIDES a partner-wide baseline of its
    // kind (#4170); with no baseline yet, the hook's org-owned default (a
    // focused org) would produce an agent that does nothing. A partner-scope
    // session with the selector shown starts partner-wide instead in that
    // case — the operator can still pick "This organization only" (#5048 QA).
    const orgKind = firstFreeKind(agents, 'organization', orgScope.orgId) ?? AI_AGENT_KINDS[0];
    const partnerWideInstead =
      showOwnerScope
      && mayCreateForAll
      && defaultOwnerScope === 'organization'
      && !partnerBaselineKinds.has(orgKind)
      && freeKinds(agents, 'partner', orgScope.orgId).length > 0;
    const ownerScope: OwnerScope = partnerWideInstead ? 'partner' : mayCreateForAll ? defaultOwnerScope : 'organization';
    return draftFrom(null, {
      ownerScope,
      kind: firstFreeKind(agents, ownerScope, orgScope.orgId) ?? AI_AGENT_KINDS[0],
    });
  });
  const [initialDraft] = useState(draft);
  const dirty = draftChanged(initialDraft, draft);
  useUnsavedGuard(dirty, t('aiAgentsPage.unsavedAgent.leaveConfirm'));
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const patch = useCallback((values: Partial<Draft>) => setDraft((current) => ({ ...current, ...values })), []);

  const [step, setStep] = useState(0);
  const isResearch = draft.kind === 'research';
  const stepKeys: readonly StepKey[] = isResearch ? RESEARCH_STEP_KEYS : STEP_KEYS;
  const stepKey = stepKeys[Math.min(step, stepKeys.length - 1)]!;
  // Furthest step the operator has reached — every step up to it stays
  // reachable from the stepper (an "Edit" link from Review sends them back;
  // returning should not cost three Next clicks — #5048 QA).
  const [maxStepReached, setMaxStepReached] = useState(0);
  // `attempt` draws the list anew, so that the same problem is read out again.
  const [problems, setProblems] = useState<{ list: string[]; fromServer: boolean; attempt: number }>({ list: [], fromServer: false, attempt: 0 });
  const setIssues = useCallback((list: string[], fromServer = false) => {
    setProblems((last) => ({ list, fromServer, attempt: last.attempt + 1 }));
  }, []);
  const issuesId = useId();
  // Where the focus goes once the step is drawn. A new object each time: the
  // same problem twice brings the person back to the field twice.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const fieldsRef = useRef<HTMLDivElement>(null);
  const [focusOn, setFocusOn] = useState<{ place: 'opened' | 'heading' | 'problem'; field?: string }>({ place: 'opened' });
  useEffect(() => {
    // The flow takes the place of the list, and of the button that opened it.
    if (focusOn.place === 'opened' && document.activeElement && document.activeElement !== document.body) return;
    const field = focusOn.field ? fieldsRef.current?.querySelector<HTMLElement>(focusOn.field) : null;
    (field ?? headingRef.current)?.focus();
  }, [focusOn]);
  const [forceNameError, setForceNameError] = useState(false);
  const [severitiesMissing, setSeveritiesMissing] = useState(false);
  const [actAck, setActAck] = useState(false);
  const [ackRefused, setAckRefused] = useState(false);
  const [saving, setSaving] = useState(false);

  // Create has no existing agent, so entering act is simply "mode is act" —
  // there is no prior mode to compare against (mirrors AiAgentForm's
  // `initialMode` always being 'off' on create).
  const enteringActMode = draft.mode === 'act' && draft.kind !== 'research';
  // A new agent that acts alone is made only after the acknowledgement.
  const ackMissing = enteringActMode && !actAck;
  const actKeysWillBeOmitted =
    draft.ownerScope !== 'organization' && draft.mode !== 'act' && draft.supervisedActionKeys.length > 0;
  const actSupported = SUPPORTED_AGENT_MODES.includes('act');
  // Mirrors the drawer's `availableKinds.length === 0` Save guard
  // (AiAgentForm.tsx): every kind for this owner is already taken, so
  // there is nothing a further step could do but submit a duplicate that
  // the server would 409 on `agent_kind_exists` anyway.
  const kindsExhausted = freeKinds(agents, draft.ownerScope, orgScope.orgId).length === 0;

  // Once one of these is put right, its line goes: it would say what is no longer true.
  useEffect(() => {
    if (!ackMissing) setAckRefused(false);
    const settled = [ackMissing ? '' : t('aiAgentsPage.issues.actAck'), kindsExhausted ? '' : t('aiAgentsPage.issues.allKindsTaken')];
    setProblems((last) => (last.fromServer || !last.list.some((issue) => settled.includes(issue))
      ? last
      : { ...last, list: last.list.filter((issue) => !settled.includes(issue)) }));
  }, [ackMissing, kindsExhausted, t]);

  const ownerOrgId = draft.ownerScope === 'organization' ? orgScope.orgId : null;
  const { catalog: fetchedCatalog, ceiling, ceilingResolved, ceilingFailed, ceilingState, loading: catalogLoading } = useAgentToolCatalog({
    kind: draft.kind,
    ownerScope: draft.ownerScope,
    orgId: ownerOrgId,
  });
  const catalog = fetchedCatalog && Array.isArray(fetchedCatalog.tools) && fetchedCatalog.presets ? fetchedCatalog : null;

  // Recipient roles + the policy-decidable registry — one hook, shared with
  // the edit drawer (#5063 review). SafetyStep renders the registry for a
  // partner draft (as a ceiling) and, in act mode, an org draft's held keys.
  const { roles, rolesFailed, policyKeys, policyKeysFailed } = useAgentFormLists();

  const stepLabel = (key: StepKey) => t(/* i18n-dynamic */ `aiAgentsPage.flow.steps.${key}.label`);
  const stepDescription = (key: StepKey) => t(/* i18n-dynamic */ `aiAgentsPage.flow.steps.${key}.description`);

  /** The gate for LEAVING step `index` forward — the same checks whether the
   *  operator clicks Next or jumps ahead from the stepper. */
  const validateStep = (index: number): string[] => {
    // Nothing else is worth asking for: with every kind taken there is no agent to create.
    if (index === 0 && kindsExhausted) return [t('aiAgentsPage.issues.allKindsTaken')];
    const found: string[] = [];
    if (index === 0 && ackMissing) {
      found.push(t('aiAgentsPage.issues.actAck'));
      setAckRefused(true);
    }
    if (index === 0 && !draft.name.trim()) {
      found.push(t('aiAgentsPage.issues.name'));
      setForceNameError(true);
    }
    if (stepKeys[index] === 'does' && ALERT_SEVERITY_KINDS.has(draft.kind) && draft.severities.length === 0) {
      found.push(t('aiAgentsPage.issues.severities'));
      setSeveritiesMissing(true);
    }
    return found;
  };

  const goToStep = (target: number) => {
    const clamped = Math.max(0, Math.min(stepKeys.length - 1, target));
    if (clamped > step) {
      // Validate every step being left behind, not just the current one: a
      // step edited earlier and then backed out of is only ever re-checked
      // here (its own Next was never clicked again). The first failing step
      // becomes the current one, so the issue always names a control that is
      // on screen.
      for (let index = step; index < clamped; index += 1) {
        const found = validateStep(index);
        if (found.length > 0) {
          setIssues(found);
          setStep(index);
          // Of several, the one that stands first on the page.
          const field = index === 0 && kindsExhausted ? (mayCreateForAll ? OWNER : undefined) : MARKED;
          setFocusOn({ place: 'problem', field });
          return;
        }
      }
      setIssues([]);
    }
    // A backward move (Back, or an Edit link from Review) keeps whatever is
    // showing — that is how a server 422 from Create stays visible on the
    // step the operator is sent back to fix it on.
    setStep(clamped);
    setFocusOn({ place: 'heading' });
    setMaxStepReached((reached) => Math.max(reached, clamped));
  };

  const goBack = () => goToStep(step - 1);
  const goNext = () => goToStep(step + 1);
  const goToSection = (section: EditSection) => goToStep(stepKeys.indexOf(section));

  const create = useCallback(async () => {
    if (saving || kindsExhausted) return;
    const found: string[] = [];
    if (draft.ownerScope === 'organization' && !orgScope.orgId) {
      found.push(t('aiAgentsPage.issues.org'));
    }
    if (found.length > 0) {
      setIssues(found);
      return;
    }
    setIssues([]);
    setSaving(true);
    // #13236 W2: the live chosen set, only when the picker could judge it
    // (create then stores the schema default, []).
    const body = buildAgentSaveBody(draft, {
      isCreate: true,
      orgId: orgScope.orgId,
      toolCapabilitiesChosen: toolCapabilitiesChosenToSend(draft, { catalogLoaded: catalog !== null, ceilingState, ceiling }),
    });
    // #13113: quoted back by the cap sentence if the server refuses the list.
    const toolAllowlistCount = Array.isArray(body.toolAllowlist) ? body.toolAllowlist.length : undefined;

    let created: AiAgentDto | null = null;
    try {
      const result = await runAction<{ data: AiAgentDto }>({
        request: () => fetchWithAuth('/ai/agents', { method: 'POST', body: JSON.stringify(body) }),
        successMessage: t('aiAgentsPage.toasts.saved'),
        errorFallback: t('aiAgentsPage.toasts.saveFailed'),
        friendly: agentFriendlyError(t, { toolAllowlistCount }),
        onUnauthorized: UNAUTHORIZED,
      });
      created = result.data;
    } catch (err) {
      handleActionError(err, t('aiAgentsPage.toasts.saveFailed'));
      // Same mapping the edit drawer uses (`agentErrors.ts`), so the two
      // surfaces can never read a 422 differently. The issues render above
      // whichever step the operator lands on, so an Edit link back to
      // Safety keeps the reason in view.
      const fieldIssues = agentSaveIssuesFromError(err, t, { recipientsSelected: draft.roleIds.length > 0, toolAllowlistCount });
      if (fieldIssues) setIssues(fieldIssues, true);
    } finally {
      setSaving(false);
    }
    if (created) onCreated(created);
  }, [draft, orgScope.orgId, saving, kindsExhausted, onCreated, setIssues, t, catalog, ceilingState, ceiling]);

  const orgName = draft.ownerScope === 'organization' ? (orgScope.org?.name ?? null) : null;

  const issueList = problems.list.length > 0 && (
    <ul
      key={problems.attempt}
      id={issuesId}
      className="list-disc space-y-1 rounded-md border border-destructive/40 bg-destructive/10 px-6 py-2 text-sm text-destructive"
      data-testid="ai-agent-issues"
    >
      {problems.list.map((issue) => (
        <li key={issue}>{issue}</li>
      ))}
    </ul>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="agent-create-flow">
      <ConfirmDialog
        open={confirmDiscard}
        onClose={() => setConfirmDiscard(false)}
        onConfirm={onCancel}
        variant="warning"
        title={t('aiAgentsPage.unsavedAgent.discardNewTitle')}
        message={t('aiAgentsPage.unsavedAgent.discardNewMessage')}
        confirmLabel={t('aiAgentsPage.unsavedAgent.discardConfirm')}
        confirmTestId="agent-create-flow-discard-confirm"
      />
      <div className="flex items-center justify-between border-b px-5 py-4">
        <h2 className="text-lg font-semibold">{t('aiAgentsPage.flow.title')}</h2>
        <button
          type="button"
          onClick={() => (dirty ? setConfirmDiscard(true) : onCancel())}
          className="rounded-md border px-3 py-1.5 text-sm font-medium"
          data-testid="agent-create-flow-cancel"
        >
          {t('aiAgentsPage.actions.cancel')}
        </button>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-6 overflow-y-auto p-5 md:grid-cols-[220px_minmax(0,1fr)]">
        <SetupStepper
          steps={stepKeys.map((key) => ({ label: stepLabel(key), description: stepDescription(key) }))}
          currentStep={step}
          onStepClick={goToStep}
          reachableStep={maxStepReached}
          orientation="vertical"
          ariaLabel={t('aiAgentsPage.flow.stepperAriaLabel')}
        />

        <div className="min-w-0 space-y-3">
          <h3 ref={headingRef} tabIndex={-1} className="text-base font-semibold focus:outline-hidden">
            {stepLabel(stepKey)}
          </h3>
          {/* In the page before there is a problem, so that the problem is read out.
              A refusal of the server is read out by its toast already. */}
          <div role="alert" className="empty:!mt-0" data-testid="agent-create-flow-problems">
            {!problems.fromServer && issueList}
          </div>
          {problems.fromServer && issueList}

          <div ref={fieldsRef}>
          {stepKey === 'purpose' && (
            <PurposeStep
              draft={draft}
              patch={patch}
              agents={agents}
              orgId={orgScope.orgId}
              showOwnerScope={showOwnerScope}
              mayCreateForAll={mayCreateForAll}
              partnerBaselineKinds={partnerBaselineKinds}
              actSupported={actSupported}
              actAck={actAck}
              onActAckChange={setActAck}
              ackMissing={ackRefused}
              actKeysWillBeOmitted={actKeysWillBeOmitted}
              forceNameError={forceNameError}
            />
          )}
          {stepKey === 'does' && (
            <WhatItDoesStep
              draft={draft}
              patch={patch}
              catalog={catalog}
              ceiling={ceiling}
              ceilingState={ceilingState}
              catalogLoading={catalogLoading}
              severitiesMissing={severitiesMissing}
              // #5065: scripts ticked on the Safety step drive run_script's
              // outcome here (partner ∩ org, like effectivePolicy.ts). Nothing
              // counts until an org draft's ceiling is actually KNOWN — an
              // in-flight or failed fetch must not read as "no baseline"
              // (#5089 review).
              authorizedScriptCount={!ceilingResolved || ceilingFailed ? 0 : authorizedScriptCountFor(draft, ceiling)}
            />
          )}
          {stepKey === 'safety' && (
            <SafetyStep
              draft={draft}
              patch={patch}
              ceiling={ceiling}
              ceilingFailed={ceilingFailed}
              ceilingResolved={ceilingResolved}
              ownerOrgId={ownerOrgId}
              roles={roles}
              rolesFailed={rolesFailed}
              policyKeys={policyKeys}
              policyKeysFailed={policyKeysFailed}
            />
          )}
          {stepKey === 'review' && (
            <ReviewStep draft={draft} patch={patch} orgId={orgScope.orgId} orgName={orgName} roles={roles} onEdit={goToSection} />
          )}
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between border-t bg-card px-5 py-4">
        <div>
          {step > 0 && (
            <button
              type="button"
              onClick={goBack}
              className="rounded-md border px-3 py-1.5 text-sm font-medium"
              data-testid="agent-create-flow-back"
            >
              {t('aiAgentsPage.flow.back')}
            </button>
          )}
        </div>
        {step < stepKeys.length - 1 ? (
          <button
            key="next"
            type="button"
            onClick={goNext}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground"
            data-testid="agent-create-flow-next"
          >
            {t('aiAgentsPage.flow.next', { step: stepLabel(stepKeys[step + 1]!) })}
          </button>
        ) : (
          <button
            key="create"
            type="button"
            // It stands where Next was: the second half of a double click there creates nothing.
            onClick={(event) => { if (event.detail <= 1) void create(); }}
            aria-disabled={saving || kindsExhausted || undefined}
            aria-describedby={problems.list.length > 0 ? issuesId : undefined}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            data-testid="agent-create-flow-create"
          >
            {t('aiAgentsPage.flow.createAgent')}
          </button>
        )}
      </div>
    </div>
  );
}
