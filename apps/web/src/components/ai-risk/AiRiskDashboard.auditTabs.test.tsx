import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Analytics, Approvals, Denials and Tool discovery ask the server for
// `ai_sessions:read_all`, which technicians and viewers do not have.

type Grant = { resource: string; action: string };
const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const readAccount = vi.hoisted(() => vi.fn(async () => undefined));
const session = vi.hoisted(() => ({ state: { user: { id: 'viewer', permissions: undefined as Grant[] | undefined } } }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: fetchWithAuthMock,
  fetchAndApplyPreferences: readAccount,
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((select: (s: typeof session.state) => unknown) => select(session.state), { getState: () => session.state, subscribe: () => () => {} }),
}));
vi.mock('./TierOverviewMatrix', () => ({ TierOverviewMatrix: () => <div data-testid="tier-matrix" /> }));
vi.mock('./RateLimitStatus', () => ({ RateLimitStatus: () => <div data-testid="rate-limits" /> }));
vi.mock('./ToolExecutionAnalytics', () => ({ ToolExecutionAnalytics: () => <div data-testid="analytics-panel" /> }));
vi.mock('./ApprovalHistoryFeed', () => ({ ApprovalHistoryHeader: () => null, ApprovalHistoryFeed: () => <div data-testid="approvals-panel" /> }));
vi.mock('./RejectionDenialLog', () => ({ RejectionDenialLog: () => <div data-testid="denials-panel" />, sessionOfEvent: () => null }));
vi.mock('./ToolDiscoveryPanel', () => ({ ToolDiscoveryPanel: () => <div data-testid="discovery-panel" /> }));

import AiRiskDashboard from './AiRiskDashboard';

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });
import { orgSwitchKeptHash } from '../../lib/orgSwitch';

const TECHNICIAN: Grant[] = [{ resource: 'devices', action: 'read' }, { resource: 'ai_sessions', action: 'use' }];
const AUDITOR: Grant[] = [...TECHNICIAN, { resource: 'ai_sessions', action: 'read_all' }];
const AUDIT_TABS = [['analytics', 'Analytics'], ['approvals', 'Approvals'], ['denials', 'Denials'], ['discovery', 'Tool discovery']] as const;

const as = (permissions: Grant[] | undefined) => { session.state = { user: { id: 'viewer', permissions } }; };
const tab = (name: string) => screen.queryByRole('tab', { name });
const note = () => screen.queryByTestId('ai-risk-tab-refused');

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  fetchWithAuthMock.mockResolvedValue({
    ok: true, status: 200,
    json: async () => ({ summary: { total: 0, byStatus: {}, byTool: [] }, timeSeries: [], executions: [], data: [] }),
  });
});

describe('AiRiskDashboard - tabs of the AI session audit', () => {
  it('are not drawn for a person who cannot read them; the others are', () => {
    as(TECHNICIAN);
    render(<AiRiskDashboard />);
    for (const [, name] of AUDIT_TABS) expect(tab(name)).toBeNull();
    for (const name of ['Guardrails', 'Rate Limits']) expect(tab(name)).toBeInTheDocument();
    expect(note()).toBeNull();
  });

  it.each([['the permission itself', AUDITOR], ['everything', [{ resource: '*', action: '*' }]]])('are drawn for a person with %s', (_, grants) => {
    as(grants);
    render(<AiRiskDashboard />);
    for (const [, name] of AUDIT_TABS) expect(tab(name)).toBeInTheDocument();
  });

  it.each(AUDIT_TABS)('an address that names #%s shows the first tab and says why, and reads nothing', async (id, name) => {
    as(TECHNICIAN);
    window.location.hash = `#${id}`;
    render(<AiRiskDashboard />);
    await act(async () => undefined);
    expect(screen.getByTestId('tier-matrix')).toBeInTheDocument();
    expect(note()!.closest('[role="status"]')).toBeInTheDocument();
    expect(note()).toHaveTextContent(name);
    expect(note()).toHaveTextContent(/your role/i);
    expect(screen.queryByTestId(`${id}-panel`)).toBeNull();
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it('a tab that the person chooses takes the line away', async () => {
    as(TECHNICIAN);
    window.location.hash = '#approvals&intent=intent-1';
    render(<AiRiskDashboard />);
    expect(note()).toBeInTheDocument();
    fireEvent.click(tab('Guardrails')!);
    expect(note()).toBeNull();
    expect(window.location.hash).toBe('#guardrails');
    expect(screen.getByTestId('tier-matrix')).toBeInTheDocument();
  });

  it('says it for an address that changes while the page is open', () => {
    as(TECHNICIAN);
    render(<AiRiskDashboard />);
    act(() => {
      window.location.hash = '#denials';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(note()).toHaveTextContent('Denials');
    expect(screen.getByTestId('tier-matrix')).toBeInTheDocument();
  });

  it('while the permissions are not known, the named tab stays; the answer then decides', async () => {
    as(undefined);
    window.location.hash = '#analytics';
    const { rerender } = render(<AiRiskDashboard />);
    expect(tab('Analytics')).toBeInTheDocument();
    expect(tab('Approvals')).toBeNull();
    expect(note()).toBeNull();
    expect(screen.queryByTestId('tier-matrix')).toBeNull();
    expect(window.location.hash).toBe('#analytics');

    as(AUDITOR);
    rerender(<AiRiskDashboard />);
    expect(await screen.findByTestId('analytics-panel')).toBeInTheDocument();
    expect(tab('Approvals')).toBeInTheDocument();
    expect(note()).toBeNull();

    as(TECHNICIAN);
    rerender(<AiRiskDashboard />);
    expect(note()).toHaveTextContent('Analytics');
    expect(screen.getByTestId('tier-matrix')).toBeInTheDocument();
    expect(screen.queryByTestId('analytics-panel')).toBeNull();
  });

  it('announces the line: the live region is there before its text', () => {
    as(TECHNICIAN);
    render(<AiRiskDashboard />);
    const region = screen.getByTestId('ai-risk-tab-refused-live');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();
    act(() => {
      window.location.hash = '#denials';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(region).toContainElement(note());
  });

  it('asks once whether the stored permissions are out of date before the refusal stands', () => {
    as(TECHNICIAN);
    const { rerender } = render(<AiRiskDashboard />);
    expect(readAccount).not.toHaveBeenCalled();
    act(() => {
      window.location.hash = '#approvals';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(readAccount).toHaveBeenCalledTimes(1);
    // The same answer comes as a new list.
    as([...TECHNICIAN]);
    rerender(<AiRiskDashboard />);
    expect(readAccount).toHaveBeenCalledTimes(1);

    as(AUDITOR);
    rerender(<AiRiskDashboard />);
    expect(note()).toBeNull();
    expect(tab('Approvals')).toBeInTheDocument();
  });

  it('a switch of the organization keeps the address, also of a refused tab', () => {
    as(TECHNICIAN);
    window.location.hash = '#denials';
    render(<AiRiskDashboard />);
    expect(orgSwitchKeptHash()).toBe('denials');
  });
});

// Each of these two asks for a permission of its own: GET /ai/tool-rate-limits
// for ai_sessions:use, GET /ai/admin/script-proposals-metrics for organizations:read.
describe('AiRiskDashboard - Rate Limits and Script Proposals', () => {
  const USER: Grant = { resource: 'ai_sessions', action: 'use' };
  const READER: Grant = { resource: 'organizations', action: 'read' };
  const CASES = [
    ['rate-limits', 'Rate Limits', USER, READER, 'AI Sessions: Use'],
    ['proposals', 'Script Proposals', READER, USER, 'Organizations: Read'],
  ] as const;

  it.each(CASES)('#%s (%s) is there with its permission only', (_id, name, own, other) => {
    as([own]);
    const { unmount } = render(<AiRiskDashboard />);
    expect(tab(name)).toBeInTheDocument();
    unmount();
    as([other]);
    render(<AiRiskDashboard />);
    expect(tab(name)).toBeNull();
    expect(tab('Guardrails')).toBeInTheDocument();
  });

  it.each(CASES)('an address that names #%s (%s) without the permission says why, and reads nothing', async (id, name, _own, other, missing) => {
    as([other]);
    window.location.hash = `#${id}`;
    render(<AiRiskDashboard />);
    await act(async () => undefined);
    expect(note()).toHaveTextContent(name);
    expect(note()).toHaveTextContent(missing);
    expect(note()).not.toHaveTextContent("other people's AI sessions");
    expect(screen.getByTestId('tier-matrix')).toBeInTheDocument();
    expect(screen.queryByTestId('rate-limits')).toBeNull();
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });
});

describe('AiRiskDashboard - the tab strip', () => {
  const names = () => screen.getAllByRole('tab').map((each) => [each.textContent, each.getAttribute('aria-selected')]);

  it('says which tab is chosen, and ties the panel to it', async () => {
    as(AUDITOR);
    window.location.hash = '#denials';
    render(<AiRiskDashboard />);
    await act(async () => undefined);
    expect(screen.getByRole('tablist')).toHaveAccessibleName();
    expect(names().filter(([, selected]) => selected === 'true')).toEqual([['Denials', 'true']]);
    expect(screen.getByRole('tabpanel', { name: 'Denials' })).toContainElement(screen.getByTestId('denials-panel'));
  });

  it('moves with the arrow keys over the tabs of the person only', async () => {
    as(TECHNICIAN);
    render(<AiRiskDashboard />);
    tab('Guardrails')!.focus();
    fireEvent.keyDown(tab('Guardrails')!, { key: 'ArrowRight' });
    await act(async () => undefined);
    expect(names()).toEqual([['Guardrails', 'false'], ['Rate Limits', 'true']]);
    expect(tab('Rate Limits')).toHaveFocus();
    expect(window.location.hash).toBe('#rate-limits');
  });
});
