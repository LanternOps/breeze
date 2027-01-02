import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AiAgentDto, AiAgentKind } from '@breeze/shared';
import ModeChoice from '../ModeChoice';
import MaturityBadge from '@/components/shared/MaturityBadge';
import AgentModelSelect from '../AgentModelSelect';
import ResearchAgentFields from '../ResearchAgentFields';
import { creatableKinds, freeKinds, type Draft } from '../agentDraft';

const inputCls = 'w-full rounded-md border bg-background px-2.5 py-1.5 text-sm';
const INSTRUCTIONS_MAX = 2000;

export interface PurposeStepProps {
  draft: Draft;
  patch: (values: Partial<Draft>) => void;
  agents: AiAgentDto[];
  orgId: string | null;
  showOwnerScope: boolean;
  /** False when this person may not make an agent for every organization. */
  mayCreateForAll: boolean;
  partnerBaselineKinds: Set<string>;
  actSupported: boolean;
  actAck: boolean;
  onActAckChange: (checked: boolean) => void;
  ackMissing?: boolean;
  actKeysWillBeOmitted: boolean;
  /** Set by the flow when a "Next" click was blocked on an empty name, so the
   *  field shows red even before the operator has focused/blurred it once. */
  forceNameError: boolean;
}

/**
 * Step 1 of the guided create flow (spec §4.6): Mode first — the only choice
 * here that can reach a device — then Kind (as cards, each naming what it
 * does, when it runs and what the recommended preset covers), owner scope,
 * name, and instructions. Mirrors `AiAgentForm.tsx`'s field order and test
 * ids everywhere the same control is reused (`ModeChoice`, the owner-scope
 * fieldset, the no-baseline hint, the name field, the instructions fieldset).
 */
export default function PurposeStep({
  draft,
  patch,
  agents,
  orgId,
  showOwnerScope,
  mayCreateForAll,
  partnerBaselineKinds,
  actSupported,
  actAck,
  onActAckChange,
  ackMissing,
  actKeysWillBeOmitted,
  forceNameError,
}: PurposeStepProps) {
  const { t } = useTranslation('settings');
  const nameInputId = useId();
  const nameErrorId = useId();
  const [nameTouched, setNameTouched] = useState(false);
  const nameInvalid = (nameTouched || forceNameError) && draft.name.trim() === '';

  const availableKinds = freeKinds(agents, draft.ownerScope, orgId);
  // Create has no existing agent, so entering act is simply "mode is act" —
  // there is no prior mode to compare against (mirrors AiAgentForm's
  // `initialMode` always being 'off' on create).
  const enteringActMode = draft.mode === 'act';
  // W2: a research draft (an org override) is name + caps only.
  const isResearch = draft.kind === 'research';

  /** The kind that "Applies to" took away because the new owner cannot have it (#16060). */
  const [replacedKind, setReplacedKind] = useState<AiAgentKind | null>(null);

  // Fleet Designer (W01, #6214): the designer kind has no shadow mode
  // (`allowedModesForKind`), and for a read-only kind `act` means "produce
  // designs" — so picking designer lands the draft on act (the only mode in
  // which it does anything) rather than on off, which sent every first-time
  // operator back to the Fleet Design page to find the agent "turned off". Off
  // stays the fallback when act is not offered. Research (W2) likewise has no
  // shadow mode (RESEARCH_ALLOWED_MODES).
  const kindPatch = (kind: AiAgentKind): Partial<Draft> =>
    kind === 'designer' || kind === 'research' ? { kind, mode: actSupported ? 'act' : 'off' } : { kind };

  /** The designer's statement is another one than that of the agents that work on devices: neither counts for the other. */
  const forgetOtherAck = (kind: AiAgentKind) => {
    if ((kind === 'designer') !== (draft.kind === 'designer')) onActAckChange(false);
  };

  const chooseKind = (kind: AiAgentKind) => {
    setReplacedKind(null);
    forgetOtherAck(kind);
    patch(kindPatch(kind));
  };

  // The chosen kind stays as long as the new owner can have it.
  const chooseOwnerScope = (ownerScope: Draft['ownerScope']) => {
    const free = freeKinds(agents, ownerScope, orgId);
    const fallback = free.includes(draft.kind) ? undefined : free[0];
    setReplacedKind(fallback ? draft.kind : null);
    if (fallback) forgetOtherAck(fallback);
    patch({ ownerScope, ...(fallback && kindPatch(fallback)) });
  };

  return (
    <div className="grid gap-3 md:grid-cols-2">
      {!isResearch && (
      <ModeChoice
        mode={draft.mode}
        onChange={(mode) => patch({ mode })}
        kind={draft.kind}
        actSupported={actSupported}
        enteringActMode={enteringActMode}
        actAck={actAck}
        onActAckChange={onActAckChange}
        ackMissing={ackMissing}
        actKeysWillBeOmitted={actKeysWillBeOmitted}
      />
      )}

      {/* Kind, as cards rather than the drawer's `<select>`: each names what
          the kind does, when it runs, and what its recommended preset
          covers — the picker's own "Recommended for {kind}" banner (spec
          §4.5) is what actually applies it, on the next step. A kind already
          taken for this owner scope renders disabled, same rule as the
          drawer's option list (`freeKinds`). */}
      <fieldset className="space-y-2 rounded-md border p-3 md:col-span-2" data-testid="ai-agent-kind">
        <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">
          {t('aiAgentsPage.fields.kind')}
        </legend>
        <div role="radiogroup" aria-label={t('aiAgentsPage.fields.kind')} className="grid gap-2 sm:grid-cols-3">
          {creatableKinds(agents, draft.ownerScope).map((kind) => {
            const selected = draft.kind === kind;
            const taken = !availableKinds.includes(kind);
            return (
              <button
                key={kind}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={taken}
                onClick={() => chooseKind(kind)}
                className={`flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 ${
                  selected ? 'border-primary bg-primary/10 ring-1 ring-primary' : 'bg-background hover:border-primary/50 hover:bg-muted/40'
                }`}
                data-testid={`ai-agent-kind-card-${kind}`}
              >
                <span className="flex items-center gap-2 text-sm font-medium">
                  {t(/* i18n-dynamic */ `aiAgentsPage.kinds.${kind}`)}
                  {kind === 'helpdesk' && <MaturityBadge feature="ai_helpdesk" />}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t(/* i18n-dynamic */ `aiAgentsPage.flow.kinds.${kind}.blurb`)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t('aiAgentsPage.flow.kindCard.runsWhenPrefix')}{' '}
                  {t(/* i18n-dynamic */ `aiAgentsPage.flow.kinds.${kind}.runsWhen`)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t('aiAgentsPage.flow.kindCard.recommendedPrefix')}{' '}
                  {t(/* i18n-dynamic */ `aiAgentsPage.flow.kinds.${kind}.recommended`)}
                </span>
                {taken && (
                  <span className="text-xs font-medium text-muted-foreground" data-testid={`ai-agent-kind-card-${kind}-taken`}>
                    {t('aiAgentsPage.flow.kindCard.taken')}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {availableKinds.length === 0 && (
          <p className="text-sm text-muted-foreground" data-testid="ai-agent-kinds-exhausted">
            {t('aiAgentsPage.issues.allKindsTaken')}
          </p>
        )}
      </fieldset>

      {showOwnerScope && (
        <fieldset className="space-y-2 rounded-md border p-3 md:col-span-2" data-testid="ai-agent-ownerscope">
          <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">
            {t('aiAgentsPage.editor.scopeLegend')}
          </legend>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="ai-agent-owner"
              value="partner"
              checked={draft.ownerScope === 'partner'}
              disabled={!mayCreateForAll}
              onChange={() => chooseOwnerScope('partner')}
              data-testid="ai-agent-owner-partner"
            />
            {t('aiAgentsPage.editor.allOrgs')}{' '}
            <span className="text-muted-foreground">{t('aiAgentsPage.editor.allOrgsHint')}</span>
          </label>
          <div className="flex items-center gap-2 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="ai-agent-owner"
                value="organization"
                checked={draft.ownerScope === 'organization'}
                disabled={!orgId}
                aria-describedby={orgId ? undefined : 'ai-agent-owner-org-needs-org'}
                onChange={() => chooseOwnerScope('organization')}
                data-testid="ai-agent-owner-org"
              />
              {t('aiAgentsPage.editor.thisOrg')}
            </label>
            {!orgId && (
              <span id="ai-agent-owner-org-needs-org" className="text-muted-foreground" data-testid="ai-agent-owner-org-needs-org">
                {t('aiAgentsPage.editor.thisOrgNeedsOrg')}
              </span>
            )}
          </div>
          <p role="status" className="text-sm text-amber-700 dark:text-amber-300" data-testid="ai-agent-kind-replaced">
            {replacedKind && t('aiAgentsPage.flow.kindCard.replaced', {
              previous: t(/* i18n-dynamic */ `aiAgentsPage.kinds.${replacedKind}`),
              current: t(/* i18n-dynamic */ `aiAgentsPage.kinds.${draft.kind}`),
            })}
          </p>
        </fieldset>
      )}

      {/* #4170: an org-only agent overrides a partner-wide baseline of the
          same kind — it is never a standalone policy. */}
      {draft.ownerScope === 'organization' && !partnerBaselineKinds.has(draft.kind) && (
        <p
          className="rounded-md border border-amber-300 bg-amber-100 px-3 py-2 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-200 md:col-span-2"
          data-testid="ai-agent-no-baseline-hint"
        >
          {t('aiAgentsPage.inertBadge.hint')}
        </p>
      )}

      <div className="space-y-1 text-sm md:col-span-2">
        <label className="block font-medium" htmlFor={nameInputId}>
          {t('aiAgentsPage.fields.name')}<span className="text-destructive">*</span>
        </label>
        <input
          id={nameInputId}
          className={`${inputCls} ${nameInvalid ? 'border-destructive' : ''}`}
          maxLength={120}
          required
          aria-invalid={nameInvalid || undefined}
          aria-describedby={nameInvalid ? nameErrorId : undefined}
          value={draft.name}
          onChange={(e) => patch({ name: e.target.value })}
          onBlur={() => setNameTouched(true)}
          data-testid="ai-agent-name"
        />
        {nameInvalid && (
          <p id={nameErrorId} className="text-xs text-destructive" data-testid="ai-agent-name-error">
            {t('aiAgentsPage.issues.name')}
          </p>
        )}
      </div>

      {isResearch ? (
        <ResearchAgentFields draft={draft} patch={patch} />
      ) : (<>
      <AgentModelSelect
        orgId={draft.ownerScope === 'partner' ? null : orgId}
        value={draft.offeringId}
        onChange={(offeringId) => patch({ offeringId, offeringIdTouched: true })}
      />

      <fieldset className="space-y-2 rounded-md border p-3 md:col-span-2">
        <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">
          {t('aiAgentsPage.sections.instructions')}
        </legend>
        <p className="text-xs text-muted-foreground">{t('aiAgentsPage.fields.instructionsHint')}</p>
        <textarea
          className={inputCls}
          rows={5}
          maxLength={INSTRUCTIONS_MAX}
          value={draft.instructions}
          onChange={(e) => patch({ instructions: e.target.value })}
          aria-label={t('aiAgentsPage.sections.instructions')}
          data-testid="ai-agent-instructions"
        />
        <p className="text-xs text-muted-foreground">
          {t('aiAgentsPage.fields.charactersLeft', { count: INSTRUCTIONS_MAX - draft.instructions.length })}
        </p>
      </fieldset>
      </>)}

      <p className="text-xs text-muted-foreground md:col-span-2" data-testid="agent-create-flow-disabled-note">
        {t('aiAgentsPage.flow.createdDisabledNote')}
      </p>
    </div>
  );
}
