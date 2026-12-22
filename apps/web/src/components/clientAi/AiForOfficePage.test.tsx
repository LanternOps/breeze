import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Stub the five tab islands — each has its own test file; here we only test
// the hash routing shell.
vi.mock('./OrgsTab', () => ({
  default: ({ onOpenPolicy }: { onOpenPolicy: (id: string) => void }) => (
    <button data-testid="stub-orgs" onClick={() => onOpenPolicy('ORG-1')}>
      orgs
    </button>
  ),
}));
vi.mock('./PolicyEditor', () => ({
  default: ({ orgId, onBack }: { orgId: string; onBack: () => void }) => (
    <div data-testid="stub-policy">
      <span data-testid="stub-policy-org">{orgId}</span>
      <button data-testid="stub-policy-back" onClick={onBack}>
        back
      </button>
    </div>
  ),
}));
vi.mock('./SessionsTab', () => ({ default: () => <div data-testid="stub-sessions" /> }));
vi.mock('./UsageTab', () => ({ default: () => <div data-testid="stub-usage" /> }));
vi.mock('./TemplatesTab', () => ({ default: () => <div data-testid="stub-templates" /> }));

const grants = vi.hoisted(() => ({
  current: undefined as { resource: string; action: string }[] | undefined,
}));
vi.mock('../../stores/auth', () => ({
  useAuthStore: (selector: (s: { user: { permissions?: { resource: string; action: string }[] } }) => unknown) =>
    selector({ user: { permissions: grants.current } }),
}));

import AiForOfficePage, { getStateFromHash } from './AiForOfficePage';

describe('AiForOfficePage', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/ai-for-office');
    grants.current = [{ resource: 'client_ai_templates', action: 'read' }];
  });

  it('the heading carries the ai_for_office Beta badge', () => {
    render(<AiForOfficePage />);
    expect(screen.getByRole('heading', { level: 1 })).toContainElement(screen.getByTestId('maturity-badge-ai_for_office'));
  });

  it('defaults to the orgs tab', () => {
    render(<AiForOfficePage />);
    expect(screen.getByTestId('stub-orgs')).toBeInTheDocument();
  });

  // #6004: the tab was called just "Usage", which read like a third AI budget
  // page next to /settings/ai-usage and the partner AI budgets tab.
  it('labels the usage tab "Office add-in usage"', () => {
    render(<AiForOfficePage />);
    expect(screen.getByTestId('ai-office-tab-usage').textContent).toBe('Office add-in usage');
  });

  it('reads the initial tab from the hash', () => {
    window.location.hash = '#sessions';
    render(<AiForOfficePage />);
    expect(screen.getByTestId('stub-sessions')).toBeInTheDocument();
  });

  it('switches tabs on click and writes the hash', () => {
    render(<AiForOfficePage />);
    fireEvent.click(screen.getByTestId('ai-office-tab-usage'));
    expect(screen.getByTestId('stub-usage')).toBeInTheDocument();
    expect(window.location.hash).toBe('#usage');
    fireEvent.click(screen.getByTestId('ai-office-tab-templates'));
    expect(screen.getByTestId('stub-templates')).toBeInTheDocument();
    expect(window.location.hash).toBe('#templates');
  });

  it('routes #policy/<orgId> deep links to the policy editor', () => {
    window.location.hash = '#policy/ORG-9';
    render(<AiForOfficePage />);
    expect(screen.getByTestId('stub-policy-org').textContent).toBe('ORG-9');
  });

  it('OrgsTab → policy editor → back round-trip updates the hash', () => {
    render(<AiForOfficePage />);
    fireEvent.click(screen.getByTestId('stub-orgs')); // calls onOpenPolicy('ORG-1')
    expect(screen.getByTestId('stub-policy-org').textContent).toBe('ORG-1');
    expect(window.location.hash).toBe('#policy/ORG-1');
    fireEvent.click(screen.getByTestId('stub-policy-back'));
    expect(screen.getByTestId('stub-orgs')).toBeInTheDocument();
    expect(window.location.hash).toBe('#orgs');
  });

  it('getStateFromHash falls back to orgs for junk hashes', () => {
    // #2421: the parser is pure — it takes the already-#-stripped hash string.
    expect(getStateFromHash('nonsense')).toEqual({ tab: 'orgs' });
    expect(getStateFromHash('policy/')).toEqual({ tab: 'orgs' });
  });

  describe('templates tab gating', () => {
    it('hides the templates tab without client_ai_templates:read', () => {
      grants.current = [{ resource: 'organizations', action: 'read' }];
      render(<AiForOfficePage />);
      expect(screen.getByTestId('ai-office-tab-usage')).toBeInTheDocument();
      expect(screen.queryByTestId('ai-office-tab-templates')).toBeNull();
    });

    it('falls back to the orgs tab on a #templates deep link without the grant and rewrites the hash', () => {
      grants.current = [{ resource: 'organizations', action: 'read' }];
      window.location.hash = '#templates';
      render(<AiForOfficePage />);
      expect(screen.queryByTestId('stub-templates')).toBeNull();
      expect(screen.getByTestId('stub-orgs')).toBeInTheDocument();
      expect(window.location.hash).toBe('#orgs');
      expect(screen.getByTestId('ai-office-tab-orgs').className).toContain('border-primary');
    });

    it('shows a loading state for #templates while permissions are still loading', () => {
      grants.current = undefined;
      window.location.hash = '#templates';
      render(<AiForOfficePage />);
      expect(screen.getByTestId('ai-office-tab-loading')).toBeInTheDocument();
      expect(screen.getByTestId('ai-office-tab-templates').className).toContain('border-primary');
      expect(screen.queryByTestId('stub-templates')).toBeNull();
      expect(screen.queryByTestId('stub-orgs')).toBeNull();
      expect(window.location.hash).toBe('#templates');
    });

    it('shows the templates tab to the wildcard grant', () => {
      grants.current = [{ resource: '*', action: '*' }];
      window.location.hash = '#templates';
      render(<AiForOfficePage />);
      expect(screen.getByTestId('ai-office-tab-templates')).toBeInTheDocument();
      expect(screen.getByTestId('stub-templates')).toBeInTheDocument();
    });
  });
});
