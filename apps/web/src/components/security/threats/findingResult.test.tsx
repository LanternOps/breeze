/** The question and the result of an action, with the real list and drawer: how long each of them stays. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FindingRow } from '@breeze/shared';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import ToastContainer, { _resetToastQueueForTests, type showToast } from '../../shared/Toast';
import { EXAMPLE_ORG, exampleAnswer, exampleDetail, exampleRow } from './threatsTestKit';

const ROW = exampleRow('s1');
const SECOND = { id: '0a000000-0000-4000-8000-000000000002', name: 'Second Org' };
const server = vi.hoisted(() => ({ answerAction: () => {}, asked: [] as string[] }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: async (path: string, init: { beforeSend?(): void; onAnswer?(status: number): void } = {}) => {
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
    server.asked.push(path);
    if (path === '/s1/threat-action') {
      init.beforeSend?.();
      await new Promise<void>((resolve) => { server.answerAction = resolve; });
      init.onAnswer?.(403);
      return reply(403, { error: 'Not yours' });
    }
    return path.startsWith('/security/findings/') ? reply(200, { data: exampleDetail(ROW) }) : reply(200, exampleAnswer([ROW], { pagination: { page: 1, limit: 50, total: 120 } }));
  },
}));
const toastsSeen = vi.hoisted(() => [] as Array<Parameters<typeof showToast>[0]>);
vi.mock('../../shared/Toast', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../shared/Toast')>();
  return { ...real, showToast: (toast: Parameters<typeof showToast>[0]) => { toastsSeen.push(toast); real.showToast(toast); } };
});
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn(async () => undefined) }));
vi.mock('@/lib/featureFlags', async (importOriginal) => ({ ...(await importOriginal<object>()), ENABLE_EDR_INTEGRATIONS: true }));

import { FindingDrawer } from './FindingDrawer';
import { _forgetSentActionsForTests, useFindingActions } from './findingActions';
import { FindingList } from './FindingList';

beforeEach(() => {
  window.history.replaceState(null, '', '/security/threats');
  localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.com', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: EXAMPLE_ORG.id, allOrgs: false, error: null, organizationsLoaded: true, organizations: [EXAMPLE_ORG, SECOND] } as never);
  server.asked.length = 0;
});
afterEach(() => {
  cleanup();
  _forgetSentActionsForTests();
  _resetToastQueueForTests();
  toastsSeen.length = 0;
});

const press = async (element: HTMLElement) => {
  await act(async () => { element.focus(); fireEvent.click(element); });
};
/** Quarantine from the menu of the open drawer, up to the question. */
const askFromDrawer = async () => {
  await press(await screen.findByTestId(`finding-drawer-menu-${ROW.key}`));
  await press(screen.getByTestId(`finding-drawer-action-quarantine-${ROW.key}`));
};
/** The same, up to the request. */
const sendFromDrawer = async () => {
  await askFromDrawer();
  await press(screen.getByTestId('threat-action-confirm'));
};
const answerCame = () => act(async () => { server.answerAction(); });
const showAll = async () => press(await screen.findByTestId('toast-action'));
const report = () => screen.queryByTestId('threat-action-report');
const closeReport = () => press(within(screen.getByRole('dialog', { name: /Quarantine:/ })).getByRole('button', { name: 'Close' }));

const showList = async () => {
  render(<><FindingList listId="security-threats" testId="findings" /><ToastContainer /></>);
  await press(await within(await screen.findByTestId('findings-table')).findByTestId(`finding-open-${ROW.key}`));
};

it('Show all opens after the drawer closed, and the focus goes to the list', async () => {
  await showList();
  await sendFromDrawer();
  await press(screen.getByTestId('finding-drawer-close'));
  await answerCame();
  await showAll();
  expect(report()).toHaveTextContent('Not yours');
  await closeReport();
  expect(report()).toBeNull();
  expect(screen.getByRole('group', { name: 'Threats' })).toHaveFocus();
});

it('while the drawer is open, the focus goes back into it', async () => {
  await showList();
  await sendFromDrawer();
  await answerCame();
  await showAll();
  expect(report()).toHaveTextContent('Not yours');
  await closeReport();
  await waitFor(() => expect(screen.getByTestId('finding-drawer')).toContainElement(document.activeElement as HTMLElement));
});

it('over an open question the focus goes back to the question', async () => {
  await showList();
  await sendFromDrawer();
  await answerCame();
  await press(await screen.findByTestId(`finding-drawer-menu-${ROW.key}`));
  await press(screen.getByTestId(`finding-drawer-action-kill-${ROW.key}`));
  await showAll();
  await closeReport();
  const question = screen.getByTestId('threat-action-dialog').closest('[role="dialog"]') ?? screen.getByTestId('threat-action-dialog');
  await waitFor(() => expect(question).toContainElement(document.activeElement as HTMLElement));
});

it('on a page without threats the result is told again, and does not go with its button', async () => {
  const page = render(<Page open rowOf={() => ROW} />);
  await sendFromDrawer();
  await answerCame();
  page.unmount();
  const toast = toastsSeen.at(-1);
  render(<ToastContainer />);
  act(() => toast!.action!.onClick());
  expect(await screen.findByTestId('toast')).toHaveTextContent('Not yours');
  expect(screen.queryByTestId('toast-action')).toBeNull();
});

/** A page that takes its drawer away when it closes. */
function Page({ open, rowOf }: { open: boolean; rowOf(key: string): FindingRow | undefined }) {
  const own = useFindingActions({ rowOf, onChanged: () => {} });
  return <>{own.dialog}{open && <FindingDrawer findingKey={ROW.key} onClose={() => {}} onChanged={() => {}} />}<ToastContainer /></>;
}

it.each(['before the answer', 'after the answer', 'while the result is open'])('a drawer that is gone %s leaves the result to the page', async (when) => {
  const rowOf = () => ROW;
  const page = render(<Page open rowOf={rowOf} />);
  const takeAway = () => act(async () => page.rerender(<Page open={false} rowOf={rowOf} />));
  await sendFromDrawer();
  if (when === 'before the answer') await takeAway();
  await answerCame();
  if (when === 'after the answer') await takeAway();
  await showAll();
  if (when === 'while the result is open') await takeAway();
  expect(screen.getAllByTestId('threat-action-report')).toHaveLength(1);
  expect(report()).toHaveTextContent('Not yours');
  // The next page does not start with it.
  page.unmount();
  render(<Page open={false} rowOf={rowOf} />);
  expect(report()).toBeNull();
});

const question = () => screen.queryByTestId('threat-action-dialog');
const askFromList = async () => {
  const view = render(<FindingList listId="security-threats" testId="findings" />);
  await press(await within(await screen.findByTestId('findings-table')).findByTestId(`findings-menu-${ROW.key}`));
  await press(screen.getByRole('menuitem', { name: 'Quarantine' }));
  return view;
};

it.each([
  ['the list', askFromList],
  ['the drawer', async () => { await showList(); await askFromDrawer(); }],
])('a question of %s does not outlive the organization it was asked in', async (_name, ask) => {
  await ask();
  expect(question()).toBeInTheDocument();
  act(() => useOrgStore.setState({ currentOrgId: SECOND.id }));
  expect(question()).toBeNull();
  // The list of the other organization is there.
  await waitFor(() => expect(server.asked.some((path) => path.includes(SECOND.id))).toBe(true));
  await screen.findByTestId('findings-table');
  expect(question()).toBeNull();
  expect(server.asked).not.toContain('/s1/threat-action');
});

it('a question of the list stays while the rows are read again in place, and over another page', async () => {
  const view = await askFromList();
  const reads = () => server.asked.filter((path) => path.startsWith('/security/findings?'));
  const first = reads().length;
  await act(async () => view.rerender(<FindingList listId="security-threats" testId="findings" refreshToken={1} />));
  await waitFor(() => expect(reads().length).toBeGreaterThan(first));
  expect(question()).toBeInTheDocument();
  await press(screen.getByTestId('findings-pager-next'));
  await waitFor(() => expect(reads().at(-1)).toContain('page=2'));
  expect(question()).toBeInTheDocument();
});
