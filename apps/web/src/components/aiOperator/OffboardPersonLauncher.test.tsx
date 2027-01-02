import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const viewer = vi.hoisted(() => ({ permissions: [{ resource: '*', action: '*' }] }));
const site = vi.hoisted(() => ({ limit: 'none' as 'unknown' | 'none' | 'limited' }));
vi.mock('@/lib/siteLimit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/siteLimit')>()),
  useSiteLimit: () => site.limit,
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (s: { user: { id: string; permissions: unknown } }) => unknown) => select({ user: { id: 'u1', permissions: viewer.permissions } }),
}));

import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import OffboardPersonLauncher from './OffboardPersonLauncher';

const fetchMock = vi.mocked(fetchWithAuth);
const ORG = '11111111-1111-4111-8111-111111111111';
const CONTACT = '33333333-3333-4333-8333-333333333333';

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}

const workflow = (readiness: string) => ({
  recipeKey: 'identity_offboarding', recipeVersion: 3, name: 'Offboard a person', summary: 's',
  gateClass: 'deterministic', targetKinds: ['contact'], readiness, missingCapabilities: [],
  alwaysManualCapabilities: [], manualStepCount: 0, degradedEffects: [], agentId: null, agentKind: 'helpdesk',
});

function routes(opts: { flag: boolean | 'unreachable'; workflows?: unknown[] }) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/config') {
      return opts.flag === 'unreachable' ? json({}, 500) : json({ features: { aiOperatorTasks: opts.flag } });
    }
    if (url.startsWith('/ai/operator/workflows')) return json({ data: opts.workflows ?? [] });
    if (url.startsWith('/devices')) return json({ data: [] });
    return json({ error: 'unexpected' }, 404);
  });
}

const workflowFetches = () => fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/ai/operator/workflows')).length;

beforeEach(() => {
  viewer.permissions = [{ resource: '*', action: '*' }];
  fetchMock.mockReset();
  useFeaturesStore.setState({
    features: { billing: false, support: false, aiOperatorTasks: false, aiAgentsSweepAct: false, aiAgentsPolicyDecide: false, toolSources: false, flows: false, preAssignmentEnrollment: false, callerVerification: false, sendingDomains: false, vendorUpdates: false, browserDesktop: false },
    loaded: false,
  });
});
afterEach(() => vi.clearAllMocks());

describe('OffboardPersonLauncher', () => {
  it('is hidden, and reads no Library, when the server flag is off', async () => {
    routes({ flag: false, workflows: [workflow('ready')] });
    const { container } = render(<OffboardPersonLauncher orgId={ORG} source="contact" contactId={CONTACT} label="Dana" />);
    await waitFor(() => expect(useFeaturesStore.getState().loaded).toBe(true));
    expect(container).toBeEmptyDOMElement();
    expect(workflowFetches()).toBe(0);
  });

  it('is hidden when /config is unreachable (fails closed)', async () => {
    routes({ flag: 'unreachable', workflows: [workflow('ready')] });
    const { container } = render(<OffboardPersonLauncher orgId={ORG} source="contact" contactId={CONTACT} label="Dana" />);
    await waitFor(() => expect(useFeaturesStore.getState().loaded).toBe(true));
    expect(container).toBeEmptyDOMElement();
  });

  /** Lets the Library read resolve and commit. Its sufficiency is proven by the positive control below. */
  async function settle() {
    await waitFor(() => expect(workflowFetches()).toBe(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it('positive control: the same settle step is enough for a ready recipe to show its launcher', async () => {
    routes({ flag: true, workflows: [workflow('ready')] });
    render(<OffboardPersonLauncher orgId={ORG} source="contact" contactId={CONTACT} label="Dana" />);
    await settle();
    expect(screen.getByTestId('offboard-launcher-contact')).toBeInTheDocument();
  });

  it.each([
    ['ai_agents:write is missing', [{ resource: 'organizations', action: '*' }, { resource: 'ai_agents', action: 'read' }]],
    ['organizations:write is missing', [{ resource: 'organizations', action: 'read' }, { resource: 'ai_agents', action: 'write' }]],
    ['organizations:read is missing', [{ resource: 'organizations', action: 'write' }, { resource: 'ai_agents', action: 'write' }]],
  ])('is hidden, and reads no Library, for a role that may not start it: %s', async (_what, permissions) => {
    viewer.permissions = permissions;
    routes({ flag: true, workflows: [workflow('ready')] });
    const { container } = render(<OffboardPersonLauncher orgId={ORG} source="contact" contactId={CONTACT} label="Dana" />);
    await waitFor(() => expect(useFeaturesStore.getState().loaded).toBe(true));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); });
    expect(container).toBeEmptyDOMElement();
    expect(workflowFetches()).toBe(0);
  });

  it('a person who is limited to some sites reads that in place of the form', async () => {
    site.limit = 'limited';
    try {
      routes({ flag: true, workflows: [workflow('ready')] });
      render(<OffboardPersonLauncher orgId={ORG} source="contact" contactId={CONTACT} label="Dana" />);
      fireEvent.click(await screen.findByTestId('offboard-launcher-contact'));
      expect(await screen.findByTestId('site-limit-notice')).toHaveTextContent('so you cannot start them');
      expect(screen.queryByTestId('start-recipe-form')).toBeNull();
    } finally {
      site.limit = 'none';
    }
  });

  it('a form that is open stays, with what was typed, when the role is read again and may not start it', async () => {
    routes({ flag: true, workflows: [workflow('ready')] });
    const view = () => <OffboardPersonLauncher orgId={ORG} source="ticket" contactId={null} label={null} />;
    const { rerender } = render(view());
    fireEvent.click(await screen.findByTestId('offboard-launcher-ticket'));
    fireEvent.change(await screen.findByTestId('start-recipe-person-hint'), { target: { value: 'Dana' } });
    viewer.permissions = [{ resource: 'ai_agents', action: 'read' }];
    rerender(view());
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.getByTestId('start-recipe-person-hint')).toHaveValue('Dana');
  });

  it('is hidden when the recipe is unavailable (what the identity flag being off produces)', async () => {
    routes({ flag: true, workflows: [workflow('unavailable')] });
    const { container } = render(<OffboardPersonLauncher orgId={ORG} source="contact" contactId={CONTACT} label="Dana" />);
    await settle();
    expect(container).toBeEmptyDOMElement();
  });

  it('is hidden when the Library has no offboarding recipe at all', async () => {
    routes({ flag: true, workflows: [] });
    const { container } = render(<OffboardPersonLauncher orgId={ORG} source="contact" contactId={CONTACT} label="Dana" />);
    await settle();
    expect(container).toBeEmptyDOMElement();
  });

  it.each(['ready', 'setup_required'])('shows on %s and opens the form with the context', async (readiness) => {
    routes({ flag: true, workflows: [workflow(readiness)] });
    render(<OffboardPersonLauncher orgId={ORG} source="contact" contactId={CONTACT} label="Dana Smith" />);
    fireEvent.click(await screen.findByTestId('offboard-launcher-contact'));
    expect(await screen.findByTestId('start-recipe-form')).toBeInTheDocument();
    expect(screen.getByTestId('start-recipe-person')).toHaveTextContent('Dana Smith');
    expect(screen.queryByTestId('start-recipe-person-hint')).toBeNull();
  });

  const open = async () => {
    routes({ flag: true, workflows: [workflow('ready')] });
    render(<OffboardPersonLauncher orgId={ORG} source="contact" contactId={CONTACT} label="Dana Smith" />);
    fireEvent.click(await screen.findByTestId('offboard-launcher-contact'));
    await screen.findByTestId('start-recipe-form');
  };

  describe.each([
    ['Close', () => { fireEvent.click(screen.getByTestId('start-recipe-close')); }],
    ['Escape', () => { fireEvent.keyDown(document.querySelector('[role="dialog"]')!, { key: 'Escape' }); }],
    ['a click beside the window', () => { fireEvent.click(document.querySelector('.dialog-backdrop')!); }],
  ] as [string, () => void][])('closing with %s', (_way, close) => {
    it('asks before what was filled in goes, and keeps it until "yes"', async () => {
      await open();
      fireEvent.change(screen.getByTestId('start-recipe-auto-reply'), { target: { value: 'Ask the front desk' } });
      close();
      const yes = await screen.findByTestId('settings-discard-confirm');
      expect(screen.getByTestId('start-recipe-auto-reply')).toHaveValue('Ask the front desk');
      fireEvent.click(yes);
      await waitFor(() => expect(screen.queryByTestId('start-recipe-form')).toBeNull());
      fireEvent.click(screen.getByTestId('offboard-launcher-contact'));
      expect(await screen.findByTestId('start-recipe-auto-reply')).not.toHaveValue('Ask the front desk');
    });

    it('asks nothing when only what Breeze filled in stands there', async () => {
      await open();
      close();
      await waitFor(() => expect(screen.queryByTestId('start-recipe-form')).toBeNull());
      expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    });
  });
});
