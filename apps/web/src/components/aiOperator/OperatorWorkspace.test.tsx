/**
 * MOUNT proof for /operator (W06 R1b Task 18): a previous wave shipped green
 * components that no page ever rendered, so these assert through the component
 * the Astro page mounts, and read the page source for its island directive.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const viewer = vi.hoisted(() => ({ permissions: [{ resource: '*', action: '*' }] }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (s: { user: { id: string; permissions: unknown } }) => unknown) => select({ user: { id: 'u1', permissions: viewer.permissions } }),
}));

const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', async (original) => ({ ...(await original<typeof import('@/lib/navigation')>()), navigateTo }));

import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { asksBeforeLeaving } from '../settings/unsavedFormsFixture';
import OperatorWorkspace from './OperatorWorkspace';

const fetchMock = vi.mocked(fetchWithAuth);
const ORG = '11111111-1111-4111-8111-111111111111';
const here = dirname(fileURLToPath(import.meta.url));

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}

const WORKFLOW = {
  recipeKey: 'identity_offboarding', recipeVersion: 3, name: 'Offboard a person', summary: 's',
  gateClass: 'deterministic', targetKinds: ['contact'], readiness: 'ready', missingCapabilities: [],
  alwaysManualCapabilities: [], manualStepCount: 0, degradedEffects: [], agentId: null, agentKind: 'helpdesk',
};

function routeFetches() {
  fetchMock.mockImplementation(async (url) => {
    const u = String(url);
    if (u.startsWith('/ai/operator/workflows')) return json({ data: [WORKFLOW] });
    if (u.startsWith('/ai/operator/tasks')) return json({ data: [], nextCursor: null });
    return json({ error: 'unexpected' }, 404);
  });
}

const workflowCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/ai/operator/workflows')).length;
const taskCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/ai/operator/tasks')).length;

beforeEach(() => {
  fetchMock.mockReset();
  routeFetches();
  window.location.hash = '';
  useOrgStore.setState({ currentOrgId: ORG });
});
afterEach(() => vi.clearAllMocks());

// jsdom has no layout: without a width the tab strip puts its tabs behind "More".
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 1000 });

describe('OperatorWorkspace (MOUNT)', () => {
  it('#tab=library renders the offboarding card through the component the page mounts', async () => {
    window.location.hash = 'tab=library';
    render(<OperatorWorkspace />);
    expect(await screen.findByTestId('recipe-card-identity_offboarding')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(`/ai/operator/workflows?orgId=${ORG}`, expect.anything());
  });

  it.each(['', 'tab=tasks'])('hash "%s" renders the task list, not the Library', async (hash) => {
    window.location.hash = hash;
    render(<OperatorWorkspace />);
    expect(await screen.findByTestId('operator-task-list-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('recipe-card-identity_offboarding')).not.toBeInTheDocument();
    expect(workflowCalls()).toBe(0);
  });

  it('switching tabs writes the hash and does not remount (refetch) the other tab', async () => {
    render(<OperatorWorkspace />);
    await screen.findByTestId('operator-task-list-empty');
    fireEvent.click(screen.getByTestId('operator-tab-library'));
    await waitFor(() => expect(window.location.hash).toBe('#tab=library'));
    await screen.findByTestId('recipe-card-identity_offboarding');
    fireEvent.click(screen.getByTestId('operator-tab-tasks'));
    await waitFor(() => expect(window.location.hash).toBe('#tab=tasks'));
    fireEvent.click(screen.getByTestId('operator-tab-library'));
    await act(async () => {});
    expect(screen.getByTestId('recipe-card-identity_offboarding')).toBeVisible();
    expect(workflowCalls()).toBe(1);
    expect(taskCalls()).toBe(1);
  });

  it('a search keeps its words when the tab changes', async () => {
    window.location.hash = 'q=print%20spooler%20%2B1';
    render(<OperatorWorkspace />);
    await screen.findByTestId('operator-task-list-no-match');
    fireEvent.click(screen.getByTestId('operator-tab-library'));
    await waitFor(() => expect(window.location.hash).toContain('tab=library'));
    fireEvent.click(screen.getByTestId('operator-tab-tasks'));
    await waitFor(() => expect(window.location.hash).toContain('tab=tasks'));
    expect(screen.getByTestId('operator-task-list-search')).toHaveValue('print spooler +1');
    expect(taskCalls()).toBe(1);
  });

  it('gives the entry of a tab the state that Back needs to stay on the page', async () => {
    render(<OperatorWorkspace />);
    await screen.findByTestId('operator-task-list-empty');
    window.history.pushState(null, '', '#tab=library');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(window.history.state).not.toBeNull();
  });

  it('starting a recipe from the Library opens the start form in place, deep-linked by #recipe=', async () => {
    window.location.hash = 'tab=library';
    render(<OperatorWorkspace />);
    fireEvent.click(await screen.findByTestId('recipe-start-identity_offboarding'));
    expect(await screen.findByTestId('start-recipe-form')).toBeInTheDocument();
    expect(screen.getByTestId('start-recipe-person-hint')).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe('#tab=library&recipe=identity_offboarding'));
  });

  it.each([
    ['tab=tasks&state=failed', 'tab=tasks&state=failed'],
    ['state=failed', 'state=failed'],
    ['tab=tasks&waiting=person&q=print%20spooler', 'tab=tasks&waiting=person&q=print%20spooler'],
    // A recipe is what one organization can start, and its form is half filled in for it.
    ['tab=library&recipe=identity_offboarding&state=waiting', 'tab=library&state=waiting'],
    ['recipe=identity_offboarding', null],
    // The header says whose tasks are shown from here on.
    ['tab=tasks&state=failed&org=org-2', 'tab=tasks&state=failed'],
  ])('a change of the organization keeps the tab and the filter of "%s", not the open recipe', async (hash, kept) => {
    window.location.hash = hash;
    const { unmount } = render(<OperatorWorkspace />);
    await act(async () => {});
    expect(orgSwitchKeptHash()).toBe(kept);
    unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('with all organizations in view, lists the tasks of all, and the Library asks for one', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    try {
      render(<OperatorWorkspace />);
      await screen.findByTestId('operator-task-list-empty');
      fireEvent.click(screen.getByTestId('operator-tab-library'));
      expect(await screen.findByTestId('recipe-library-no-org')).toHaveTextContent('Select an organization to see which recipes it can run.');
      expect(workflowCalls()).toBe(0);
    } finally {
      useOrgStore.setState({ allOrgs: false });
    }
  });

  it('the Astro page imports the workspace with an island directive', () => {
    const page = readFileSync(join(here, '../../pages/operator/index.astro'), 'utf8');
    expect(page).toContain("import OperatorWorkspace from '../../components/aiOperator/OperatorWorkspace'");
    expect(page).toMatch(/<OperatorWorkspace[^>]*client:load/);
  });

  it('has the shared page header and tab strip', async () => {
    render(<OperatorWorkspace />);
    await screen.findByTestId('operator-task-list-empty');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('AI Tasks');
    fireEvent.keyDown(screen.getByTestId('operator-tab-tasks'), { key: 'ArrowRight' });
    await waitFor(() => expect(window.location.hash).toBe('#tab=library'));
    expect(screen.getByTestId('operator-tab-library')).toHaveAttribute('aria-controls', screen.getByRole('tabpanel').id);
  });
});

describe('OperatorWorkspace: a start form in the Library that holds text', () => {
  const ONBOARDING = { ...WORKFLOW, recipeKey: 'identity_onboarding', name: 'Onboard a person' };
  const person = () => screen.getByTestId('start-recipe-person-hint');
  const openForm = async () => {
    fetchMock.mockImplementation(async (url) => {
      const u = String(url);
      if (u.startsWith('/ai/operator/workflows')) return json({ data: [WORKFLOW, ONBOARDING] });
      if (u === '/ai/operator/task-drafts') {
        return json({ data: {
          recipeKey: 'identity_offboarding', recipeVersion: 3, input: {}, workflow: WORKFLOW,
          person: { resolved: { id: '33333333-3333-4333-8333-333333333333', name: 'Dana', email: null }, candidates: [] },
          plannedEffectTools: [], degradedEffectTools: [], manualWork: [],
        } });
      }
      if (u === '/ai/operator/tasks') return json({ taskId: 'task-new', replayed: false }, 202);
      return json({ data: [], nextCursor: null, pagination: { total: 0 } });
    });
    window.location.hash = 'tab=library';
    // Its hashchange comes later; the page must not get it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const view = render(<OperatorWorkspace />);
    fireEvent.click(await screen.findByTestId('recipe-start-identity_offboarding'));
    await waitFor(() => expect(window.location.hash).toBe('#tab=library&recipe=identity_offboarding'));
    await screen.findByTestId('start-recipe-form');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    return view;
  };
  const type = () => fireEvent.change(person(), { target: { value: 'Dana' } });
  const question = () => screen.queryByTestId('settings-discard-dialog');

  it('asks before the page is left, by a link or for another organization; untouched it asks nothing', async () => {
    await openForm();
    expect(asksBeforeLeaving()).toBe(false);
    type();
    expect(asksBeforeLeaving()).toBe(true);
    fireEvent.change(person(), { target: { value: '' } });
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('a step back in the browser asks first; refused, the text stays', async () => {
    await openForm();
    type();
    act(() => { window.location.hash = '#tab=library'; });
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(question()).toBeNull());
    expect(person()).toHaveValue('Dana');
    expect(window.location.hash).toBe('#tab=library&recipe=identity_offboarding');
  });

  it('a step back after "Discard" closes the form, and nothing is asked any more', async () => {
    await openForm();
    type();
    act(() => { window.location.hash = '#tab=library'; });
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('start-recipe-form')).toBeNull());
    expect(window.location.hash).toBe('#tab=library');
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('a step back from an untouched form asks nothing', async () => {
    await openForm();
    act(() => { window.location.hash = '#tab=library'; });
    await waitFor(() => expect(screen.queryByTestId('start-recipe-form')).toBeNull());
    expect(question()).toBeNull();
  });

  it('another recipe asks before it replaces the form, once', async () => {
    await openForm();
    type();
    fireEvent.click(screen.getByTestId('recipe-start-identity_onboarding'));
    const yes = await screen.findByTestId('settings-discard-confirm');
    expect(person()).toHaveValue('Dana');
    expect(window.location.hash).toBe('#tab=library&recipe=identity_offboarding');
    fireEvent.click(yes);
    await waitFor(() => expect(screen.getByTestId('start-recipe-form')).toHaveAttribute('data-recipe-key', 'identity_onboarding'));
    await waitFor(() => expect(window.location.hash).toBe('#tab=library&recipe=identity_onboarding'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(question()).toBeNull();
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('another recipe replaces an untouched form at once', async () => {
    await openForm();
    fireEvent.click(screen.getByTestId('recipe-start-identity_onboarding'));
    await waitFor(() => expect(screen.getByTestId('start-recipe-form')).toHaveAttribute('data-recipe-key', 'identity_onboarding'));
    expect(question()).toBeNull();
  });

  it('Start of the recipe that is open asks nothing and keeps the text', async () => {
    await openForm();
    type();
    fireEvent.click(screen.getByTestId('recipe-start-identity_offboarding'));
    expect(question()).toBeNull();
    expect(person()).toHaveValue('Dana');
  });

  it('Close asks one question', async () => {
    await openForm();
    type();
    fireEvent.click(screen.getByTestId('start-recipe-close'));
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('start-recipe-form')).toBeNull());
    await waitFor(() => expect(window.location.hash).toBe('#tab=library'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(question()).toBeNull();
  });

  it('the other tab and back asks nothing: the form stays as it is', async () => {
    await openForm();
    type();
    fireEvent.click(screen.getByTestId('operator-tab-tasks'));
    await waitFor(() => expect(window.location.hash).toContain('tab=tasks'));
    fireEvent.click(screen.getByTestId('operator-tab-library'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(question()).toBeNull();
    expect(person()).toHaveValue('Dana');
  });

  it('a recipe that was started opens its task without a question', async () => {
    await openForm();
    type();
    fireEvent.click(screen.getByTestId('start-recipe-preview-button'));
    await waitFor(() => expect(screen.getByTestId('start-recipe-submit')).toBeEnabled());
    // What the guard says at the moment of the navigation.
    const asked: boolean[] = [];
    navigateTo.mockImplementation(async () => { asked.push(asksBeforeLeaving()); return 'soft'; });
    fireEvent.click(screen.getByTestId('start-recipe-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/operator/tasks/task-new'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(asked).toEqual([false]);
    // A full page load starts a moment later, and asks the browser.
    expect(asksBeforeLeaving()).toBe(false);
  });
});
