import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import WhatItDoesStep from './WhatItDoesStep';
import { draftFrom, type Draft } from '../agentDraft';

function setup(overrides: Partial<Draft> = {}) {
  const draft: Draft = { ...draftFrom(null, { ownerScope: 'organization', kind: 'helpdesk' }), ...overrides };
  const patch = vi.fn();
  render(
    <WhatItDoesStep draft={draft} patch={patch} catalog={null} ceiling={null} ceilingState="loading" catalogLoading={false} />,
  );
  return { patch };
}

describe('WhatItDoesStep — ticketWorkRuns', () => {
  it('is enabled for a helpdesk agent on an org row and patches ticketWorkRuns', () => {
    const { patch } = setup();
    const box = screen.getByTestId('ai-agent-ticket-work-runs');
    expect(box).not.toBeDisabled();
    fireEvent.click(box);
    expect(patch).toHaveBeenCalledWith({ ticketWorkRuns: true });
  });

  it('is disabled on a partner-wide row', () => {
    setup({ ownerScope: 'partner' });
    expect(screen.getByTestId('ai-agent-ticket-work-runs')).toBeDisabled();
  });

  it('is not rendered for a non-helpdesk kind', () => {
    setup({ kind: 'triage' });
    expect(screen.queryByTestId('ai-agent-ticket-work-runs')).toBeNull();
  });
});

describe('WhatItDoesStep — ticketReplyMode', () => {
  it('patches review when chosen on an org row', () => {
    const { patch } = setup();
    expect(screen.getByTestId('ai-agent-ticket-reply-mode-draft')).toBeChecked();
    fireEvent.click(screen.getByTestId('ai-agent-ticket-reply-mode-review'));
    expect(patch).toHaveBeenCalledWith({ ticketReplyMode: 'review' });
  });

  it('is disabled on a partner-wide row', () => {
    setup({ ownerScope: 'partner' });
    expect(screen.getByTestId('ai-agent-ticket-reply-mode-draft')).toBeDisabled();
    expect(screen.getByTestId('ai-agent-ticket-reply-mode-review')).toBeDisabled();
  });
});

describe('WhatItDoesStep — maturity label', () => {
  it('shows the ai_helpdesk Beta badge for the helpdesk kind', () => {
    setup();
    expect(screen.getByTestId('maturity-badge-ai_helpdesk')).toBeInTheDocument();
  });

  it.each(['triage', 'patch', 'designer', 'research', 'troubleshoot'] as const)('shows no badge for the %s kind', (kind) => {
    setup({ kind });
    expect(screen.queryByTestId('maturity-badge-ai_helpdesk')).toBeNull();
  });
});
