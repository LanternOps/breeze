import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import MonitorEditor from './MonitorEditor';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { permissions: [{ resource: 'alerts', action: 'write' }] } }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string | null }) => unknown) => selector({ currentOrgId: 'org-1' }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'partner-1' } }),
}));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: true, defaultOwnerScope: 'organization' }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const choose = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
const duration = () => screen.getByTestId('condition-field-durationMinutes');

/** Saves, and answers with the condition that was sent. */
async function savedCondition() {
  choose('monitor-editor-name', 'Watch it');
  fireEvent.click(screen.getByTestId('monitor-editor-save'));
  const sent = () => fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
  await waitFor(() => expect(sent()).toBeDefined());
  return JSON.parse(sent()![1]!.body as string).condition;
}

beforeEach(async () => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_input, init) =>
    init?.method === 'POST' ? json({ data: { id: 'new-1' } }, 201) : json({ data: [] }));
  render(<MonitorEditor />);
  await screen.findByTestId('monitor-editor');
});

// A new monitor starts as CPU with 5 minutes. These kinds have the same field, but start without a value.
it.each(['bandwidth', 'disk_io', 'process_resource', 'script'])(
  'a new %s monitor shows the duration it saves: none', async (kind) => {
    choose('monitor-editor-kind', kind);
    expect(duration()).toHaveValue(null);
    expect(await savedCondition()).not.toHaveProperty('durationMinutes');
  });

it('does not bring the duration back from a kind chosen in between', async () => {
  choose('monitor-editor-kind', 'service');
  choose('monitor-editor-kind', 'script');
  expect(duration()).toHaveValue(null);
});

it('saves a duration entered after the kind was changed', async () => {
  choose('monitor-editor-kind', 'script');
  choose('condition-field-durationMinutes', '10');
  expect(await savedCondition()).toMatchObject({ durationMinutes: 10 });
});

it('a kind with a default duration has it back after a kind without one', async () => {
  choose('monitor-editor-kind', 'script');
  choose('monitor-editor-kind', 'disk');
  expect(duration()).toHaveValue(5);
  expect(await savedCondition()).toEqual({ operator: 'gt', value: 90, durationMinutes: 5 });
});

it('a composite part shows the duration it saves after its kind was changed', async () => {
  choose('monitor-editor-kind', 'composite');
  choose('composite-kind-0', 'bandwidth');
  const part = screen.getByTestId('composite-child-0');
  expect(part.querySelector('[data-testid="condition-field-durationMinutes"]')).toHaveValue(null);
  const { children } = await savedCondition();
  expect(children[0]).toEqual({ kind: 'bandwidth', condition: { direction: 'total', operator: 'gt', value: 100 } });
  expect(children[1]).toEqual({ kind: 'memory', condition: { operator: 'gt', value: 90, durationMinutes: 5 } });
});
