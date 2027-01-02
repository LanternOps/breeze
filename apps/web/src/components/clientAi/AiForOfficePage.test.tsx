import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { giveTabsRoom } from '@/testUtils/tabWidths';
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
  default: ({ orgId, onBack, onDirtyChange }: { orgId: string; onBack: () => void; onDirtyChange?: (d: boolean) => void }) => (
    <div data-testid="stub-policy">
      <button data-testid="stub-policy-edit" onClick={() => onDirtyChange?.(true)}>edit</button>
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
vi.mock('../../stores/auth', async (original) => ({
  ...(await original<typeof import('../../stores/auth')>()),
  useAuthStore: (selector: (s: { user: { permissions?: { resource: string; action: string }[] } }) => unknown) =>
    selector({ user: { permissions: grants.current } }),
}));

import AiForOfficePage, { getStateFromHash } from './AiForOfficePage';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';

it.each([
  ['orgs&orgs.sort=cost.desc', { tab: 'orgs' }],
  ['orgs.size=25', { tab: 'orgs' }],
  ['templates&templates.q=budget', { tab: 'templates' }],
  ['sessions&sessions.page=2', { tab: 'sessions' }],
  ['sessions/s-1&sessions.page=2', { tab: 'sessions', session: 's-1' }],
  ['policy/ORG-1&x=1', { tab: 'policy', orgId: 'ORG-1' }],
])('a link that also names the order or page of a list (#%s) opens its tab', (hash, state) => {
  expect(getStateFromHash(hash)).toEqual(state);
});

describe('another organization picked at the top', () => {
  it.each([
    ['#sessions', 'sessions'],
    ['#templates&templates.q=budget', 'templates'],
    ['#usage', 'usage'],
    ['#sessions/s-1&sessions.page=2', 'sessions'],
    ['#policy/ORG-1', 'orgs'],
    ['', 'orgs'],
  ])('keeps the tab of %s, and nothing of the organization before', (hash, kept) => {
    grants.current = [{ resource: 'client_ai_templates', action: 'read' }];
    window.history.replaceState(null, '', `/ai-for-office${hash}`);
    const { unmount } = render(<AiForOfficePage />);
    expect(orgSwitchKeptHash()).toBe(kept);
    unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });
});

describe('AiForOfficePage', () => {
  giveTabsRoom();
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

  it('a link to one session opens the sessions tab', () => {
    window.location.hash = '#sessions/SESSION-1';
    render(<AiForOfficePage />);
    expect(screen.getByTestId('stub-sessions')).toBeInTheDocument();
    expect(getStateFromHash('sessions/')).toEqual({ tab: 'sessions' });
  });

  it('a session link followed from an edited policy still leads to that session once the edits are dropped', async () => {
    window.location.hash = '#policy/ORG-1';
    render(<AiForOfficePage />);
    fireEvent.click(await screen.findByTestId('stub-policy-edit'));
    window.history.replaceState(null, '', '#sessions/SESSION-1');
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    fireEvent.click(await screen.findByTestId('ai-office-policy-discard-confirm'));
    expect(screen.getByTestId('stub-sessions')).toBeInTheDocument();
    expect(window.location.hash).toBe('#sessions/SESSION-1');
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

  it('asks before a tab or the browser takes away an edited policy', async () => {
    const keepEditing = async () => {
      const discard = await screen.findByTestId('ai-office-policy-discard-confirm');
      fireEvent.click(within(discard.parentElement!).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByTestId('ai-office-policy-discard-confirm')).toBeNull();
      expect(screen.getByTestId('stub-policy')).toBeInTheDocument();
      expect(window.location.hash).toBe('#policy/ORG-1');
    };
    window.location.hash = '#policy/ORG-1';
    render(<AiForOfficePage />);
    fireEvent.click(await screen.findByTestId('stub-policy-edit'));

    fireEvent.click(screen.getByTestId('ai-office-tab-usage'));
    await keepEditing();
    fireEvent.click(screen.getByTestId('stub-policy-back'));
    await keepEditing();

    // Back, or a link that only changes the hash.
    window.history.replaceState(null, '', '#sessions');
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await keepEditing();

    fireEvent.click(screen.getByTestId('ai-office-tab-usage'));
    fireEvent.click(await screen.findByTestId('ai-office-policy-discard-confirm'));
    expect(screen.getByTestId('stub-usage')).toBeInTheDocument();
    expect(window.location.hash).toBe('#usage');
  });

  it('says which tab is open, and the arrow keys go through them', async () => {
    const user = userEvent.setup();
    render(<AiForOfficePage />);
    expect(screen.getByRole('tablist', { name: 'Breeze AI for Office' })).toBeInTheDocument();
    const tab = (name: string) => screen.getByRole('tab', { name });
    expect(tab('Organizations')).toHaveAttribute('aria-selected', 'true');
    tab('Organizations').focus();
    await user.keyboard('{ArrowRight}');
    expect(tab('Sessions')).toHaveFocus();
    expect(tab('Sessions')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Organizations')).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('tabpanel', { name: 'Sessions' })).toContainElement(screen.getByTestId('stub-sessions'));
    expect(window.location.hash).toBe('#sessions');
  });

  it('the policy of an organization stands under the tab Organizations', () => {
    window.location.hash = '#policy/ORG-9';
    render(<AiForOfficePage />);
    expect(screen.getByRole('tab', { name: 'Organizations' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: 'Organizations' })).toContainElement(screen.getByTestId('stub-policy'));
  });

  it('the keys do not leave an edited policy either: the focus stays on its tab until the answer', async () => {
    const user = userEvent.setup();
    window.location.hash = '#policy/ORG-1';
    render(<AiForOfficePage />);
    fireEvent.click(screen.getByTestId('stub-policy-edit'));
    screen.getByRole('tab', { name: 'Organizations' }).focus();
    await user.keyboard('{ArrowRight}');
    const discard = await screen.findByTestId('ai-office-policy-discard-confirm');
    expect(screen.getByTestId('stub-policy')).toBeInTheDocument();
    discard.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('stub-sessions')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Sessions' })).toHaveFocus());
  });
});
