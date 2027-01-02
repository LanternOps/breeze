import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '../../stores/auth';
import PeripheralActivityLog from './PeripheralActivityLog';
import PeripheralPoliciesList from './PeripheralPoliciesList';
import { describeFailedReads } from '../security/readStatesSuite';
import { answer, FAULTS, serve, type Handler } from '../security/readStatesTestKit';

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'organizations', action: 'write' }] } } as never);
});

const POLICIES = '/peripherals/policies';
const ACTIVITY = '/peripherals/activity';
const policies = (...names: string[]): Handler => () =>
  answer({ data: names.map((name) => ({ id: name, name, deviceClass: 'storage', action: 'block', isActive: true })) });
const activity = (total: number, ...names: string[]): Handler => () => answer({
  data: names.map((name) => ({ id: name, eventType: 'blocked', peripheralType: 'storage', deviceId: 'd', deviceName: name, occurredAt: '2026-03-01T12:00:00.000Z' })),
  pagination: { total, limit: 50, offset: 0 },
});

describeFailedReads(fetchWithAuth, [
  { name: 'Policies', el: () => <PeripheralPoliciesList />, url: POLICIES, id: 'peripheral-policies', full: policies('Block sticks'), shown: 'Block sticks', empty: /No peripheral policies/ },
  { name: 'Activity', el: () => <PeripheralActivityLog />, url: ACTIVITY, id: 'peripheral-activity', full: activity(1, 'WS-1'), shown: 'WS-1', empty: /No peripheral activity/ },
]);

describe('a read that took too long', () => {
  it.each([
    ['policies', <PeripheralPoliciesList key="p" />, POLICIES, 'peripheral-policies-error', 'Failed to fetch policies'],
    ['activity', <PeripheralActivityLog key="a" />, ACTIVITY, 'peripheral-activity-error', 'Failed to fetch activity'],
  ])('%s: says what was read', async (_name, page, url, id, title) => {
    serve(fetchWithAuth, { [url]: () => answer({}, 504) });
    render(page);
    expect(await screen.findByTestId(id)).toHaveTextContent(title);
    expect(screen.getByTestId(id)).toHaveTextContent('Try again in a moment.');
  });
});

describe('Policies: none and none that match', () => {
  it('offers to create the first policy when there is none', async () => {
    serve(fetchWithAuth, { [POLICIES]: policies() });
    render(<PeripheralPoliciesList />);
    expect(await screen.findByTestId('peripheral-policies-none')).toBeInTheDocument();
    expect(screen.queryByTestId('peripheral-policies-no-match')).toBeNull();
    fireEvent.click(screen.getByTestId('peripheral-policies-none-create'));
    expect(await screen.findByRole('heading', { name: 'Create Peripheral Policy' })).toBeInTheDocument();
  });

  it('says that the filter matches nothing, and clears it', async () => {
    serve(fetchWithAuth, { [POLICIES]: (url) => policies(...(url.includes('deviceClass') ? [] : ['Block sticks']))(url) });
    render(<PeripheralPoliciesList />);
    await screen.findAllByText('Block sticks');
    fireEvent.click(screen.getByTestId('peripheral-policies-filter-add'));
    fireEvent.click(within(await screen.findByTestId('peripheral-policies-filter-fields')).getByRole('button', { name: 'Device class' }));
    fireEvent.click(await screen.findByTestId('peripheral-policies-no-match-clear-filters'));
    expect((await screen.findAllByText('Block sticks')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('peripheral-policies-none')).toBeNull();
  });
});

describe('Activity', () => {
  it('tells none from none that match, and clears the filters', async () => {
    serve(fetchWithAuth, { [ACTIVITY]: activity(0) });
    render(<PeripheralActivityLog />);
    expect(await screen.findByTestId('peripheral-activity-none')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Vendor (whole name)'), { target: { value: 'Acme' } });
    fireEvent.click(await screen.findByTestId('peripheral-activity-no-match-clear-filters'));
    expect(await screen.findByTestId('peripheral-activity-none')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Vendor (whole name)')).toHaveValue('');
  });

  it('the rows of page 1 do not stay when page 2 cannot be read', async () => {
    serve(fetchWithAuth, { [ACTIVITY]: (url) => (url.includes('offset=50') ? FAULTS[0]![1](url) : activity(80, 'WS-1')(url)) });
    render(<PeripheralActivityLog />);
    await screen.findAllByText('WS-1');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByTestId('peripheral-activity-error')).toBeInTheDocument();
    expect(screen.queryByText('WS-1')).toBeNull();
  });
});
