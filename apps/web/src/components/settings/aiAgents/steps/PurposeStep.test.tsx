import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AiAgentDto } from '@breeze/shared';
vi.mock('../AgentModelSelect', () => ({
  default: ({ onChange }: { onChange: (id: string | null) => void }) => (
    <button type="button" data-testid="ai-agent-model" onClick={() => onChange('opus')}>stub</button>
  ),
}));

import PurposeStep from './PurposeStep';
import { draftFrom, type Draft } from '../agentDraft';

function setup(overrides: Partial<Draft> = {}, propOverrides: Partial<Parameters<typeof PurposeStep>[0]> = {}) {
  const draft: Draft = { ...draftFrom(null, { ownerScope: 'organization', kind: 'triage' }), ...overrides };
  const patch = vi.fn();
  const onActAckChange = vi.fn();
  const props = {
    draft,
    patch,
    agents: [] as AiAgentDto[],
    orgId: 'org-1',
    showOwnerScope: false,
    mayCreateForAll: true,
    partnerBaselineKinds: new Set<string>(),
    actSupported: true,
    actAck: false,
    onActAckChange,
    actKeysWillBeOmitted: false,
    forceNameError: false,
    ...propOverrides,
  };
  render(<PurposeStep {...props} />);
  return { patch, onActAckChange };
}

describe('PurposeStep — Fleet Designer (W01)', () => {
  it('renders the designer kind card with its own blurb, runsWhen and recommended copy', () => {
    setup();
    const card = screen.getByTestId('ai-agent-kind-card-designer');
    expect(card).toHaveTextContent('Fleet designer');
    expect(card).toHaveTextContent(
      'Reads the whole fleet and writes a justified monitoring design for a technician to approve.',
    );
    expect(card).toHaveTextContent('you start a Fleet Design for an organization, or on a quarterly schedule');
    expect(card).toHaveTextContent('a clean-slate migration, or a quarterly configuration audit');
  });

  it('passes the draft kind through to ModeChoice, which hides shadow for a designer draft (#6214)', () => {
    setup({ kind: 'designer', mode: 'off' });
    expect(screen.queryByTestId('ai-agent-mode-shadow')).toBeNull();
    expect(screen.getByTestId('ai-agent-mode-act')).toHaveTextContent('On');
  });

  it('leaves shadow offered for a non-designer draft', () => {
    setup({ kind: 'triage', mode: 'off' });
    expect(screen.getByTestId('ai-agent-mode-shadow')).not.toBeDisabled();
  });

  // The two statements differ: one delivers designs, the other works on devices without anybody watching.
  it.each([
    ['designer', 'triage', true], ['triage', 'designer', true], ['triage', 'patch', false],
  ] as const)('from %s to %s: the other statement has to be acknowledged again: %s', (from, to, again) => {
    const { onActAckChange } = setup({ kind: from, mode: 'act' }, { actAck: true });
    fireEvent.click(screen.getByTestId(`ai-agent-kind-card-${to}`));
    if (again) expect(onActAckChange).toHaveBeenCalledWith(false);
    else expect(onActAckChange).not.toHaveBeenCalled();
  });

  // #6214: a designer that lands on off sends the operator straight back to
  // the Fleet Design page to discover the agent is "turned off".
  it('patches mode to act when switching to designer (from shadow or off)', () => {
    const { patch } = setup({ kind: 'triage', mode: 'shadow' });
    fireEvent.click(screen.getByTestId('ai-agent-kind-card-designer'));
    expect(patch).toHaveBeenCalledWith({ kind: 'designer', mode: 'act' });
  });

  it('falls back to off when switching to designer while act is not offered to this tenant', () => {
    const { patch } = setup({ kind: 'triage', mode: 'shadow' }, { actSupported: false });
    fireEvent.click(screen.getByTestId('ai-agent-kind-card-designer'));
    expect(patch).toHaveBeenCalledWith({ kind: 'designer', mode: 'off' });
  });

  it('does not touch mode when switching between two non-designer kinds from shadow', () => {
    const { patch } = setup({ kind: 'triage', mode: 'shadow', ownerScope: 'partner' });
    fireEvent.click(screen.getByTestId('ai-agent-kind-card-patch'));
    expect(patch).toHaveBeenCalledWith({ kind: 'patch' });
  });
});

describe('PurposeStep — "Applies to" keeps the chosen kind (#16060)', () => {
  const taken = (kind: string, ownerScope: 'partner' | 'organization') =>
    ({ id: `${ownerScope}-${kind}`, kind, ownerScope, orgId: ownerScope === 'organization' ? 'org-1' : null }) as unknown as AiAgentDto;

  it.each([
    ['organization', 'partner', 'ai-agent-owner-org'],
    ['partner', 'organization', 'ai-agent-owner-partner'],
  ] as const)('keeps a kind that is free for the %s', (ownerScope, from, radio) => {
    const { patch } = setup({ kind: 'helpdesk', ownerScope: from }, { showOwnerScope: true });
    fireEvent.click(screen.getByTestId(radio));
    expect(patch).toHaveBeenCalledWith({ ownerScope });
    expect(screen.getByTestId('ai-agent-kind-replaced')).toBeEmptyDOMElement();
  });

  it('changes a kind the new owner already has, and says so until a kind is picked', () => {
    const { patch } = setup(
      { kind: 'helpdesk', ownerScope: 'partner' },
      { showOwnerScope: true, agents: [taken('helpdesk', 'organization')] },
    );
    fireEvent.click(screen.getByTestId('ai-agent-owner-org'));
    expect(patch).toHaveBeenCalledWith({ ownerScope: 'organization', kind: 'triage' });
    expect(screen.getByTestId('ai-agent-kind-replaced')).toHaveTextContent('Help desk is not available for this owner.');
    fireEvent.click(screen.getByTestId('ai-agent-kind-card-patch'));
    expect(screen.getByTestId('ai-agent-kind-replaced')).toBeEmptyDOMElement();
  });

  it('moves the mode too when the replacement has no shadow mode', () => {
    const { patch } = setup(
      { kind: 'helpdesk', mode: 'shadow', ownerScope: 'partner' },
      { showOwnerScope: true, agents: (['triage', 'patch', 'helpdesk'] as const).map((kind) => taken(kind, 'organization')) },
    );
    fireEvent.click(screen.getByTestId('ai-agent-owner-org'));
    expect(patch).toHaveBeenCalledWith({ ownerScope: 'organization', kind: 'designer', mode: 'act' });
  });
});

describe('PurposeStep — "This organization only"', () => {
  it('is locked without an organization, and says beside it what to do first', () => {
    const { patch } = setup({ ownerScope: 'partner' }, { showOwnerScope: true, orgId: null });
    const choice = screen.getByTestId('ai-agent-owner-org');
    expect(choice).toBeDisabled();
    expect(choice).toHaveAccessibleDescription('Choose an organization in the header first.');
    // Said once: not in the name as well.
    expect(choice).toHaveAccessibleName('This organization only');
    choice.click();
    expect(patch).not.toHaveBeenCalledWith(expect.objectContaining({ ownerScope: 'organization' }));
  });

  it('is open with an organization, without the line', () => {
    const { patch } = setup({ ownerScope: 'partner' }, { showOwnerScope: true, orgId: 'org-1' });
    fireEvent.click(screen.getByTestId('ai-agent-owner-org'));
    expect(patch).toHaveBeenCalledWith(expect.objectContaining({ ownerScope: 'organization' }));
    expect(screen.queryByTestId('ai-agent-owner-org-needs-org')).toBeNull();
  });
});

describe('PurposeStep — model select (W05)', () => {
  it('renders the model select and a change marks offeringId touched', () => {
    const { patch } = setup();
    fireEvent.click(screen.getByTestId('ai-agent-model'));
    expect(patch).toHaveBeenCalledWith({ offeringId: 'opus', offeringIdTouched: true });
  });
});

describe('PurposeStep — maturity label', () => {
  it('shows the ai_helpdesk Beta badge on the help desk kind card only', () => {
    setup();
    const badge = screen.getByTestId('maturity-badge-ai_helpdesk');
    expect(screen.getByTestId('ai-agent-kind-card-helpdesk')).toContainElement(badge);
    expect(screen.getAllByTestId('maturity-badge-ai_helpdesk')).toHaveLength(1);
  });
});
