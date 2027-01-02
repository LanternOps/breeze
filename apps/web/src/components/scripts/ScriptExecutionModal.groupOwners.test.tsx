import { i18n, loadLocale } from '@/lib/i18n';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUPPORTED_LOCALES } from '@breeze/shared';

import ScriptExecutionModal from './ScriptExecutionModal';
import type { Script } from './ScriptList';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { ActionError } from '../../lib/runAction';

// On /scripts no request carries the organization of the header, so the list holds every organization's groups.
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  getAmbientOrgId: () => null,
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const script: Script = {
  id: 'sc-1', name: 'Rotate token', language: 'powershell', category: 'Maintenance', osTypes: ['windows'],
  createdAt: '2026-08-13T00:00:00.000Z', updatedAt: '2026-08-13T00:00:00.000Z',
};

type Row = { id: string; name: string; type: string; deviceCount: number; orgId: string | null; ownerScope: string };
const group = (id: string, name: string, orgId: string | null, deviceCount = 2): Row =>
  ({ id, name, type: 'static', deviceCount, orgId, ownerScope: orgId === null ? 'partner' : 'organization' });

const TWO_KIOSKS = [group('k-contoso', 'Kiosks', 'org-b', 3), group('k-acme', 'Kiosks', 'org-a'), group('desk', 'Front desk', 'org-a', 1)];
let groups: Row[];

const respond = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function inHeader(currentOrgId: string | null) {
  useOrgStore.setState({
    currentOrgId,
    allOrgs: currentOrgId === null,
    organizations: [{ id: 'org-a', name: 'Acme' }, { id: 'org-b', name: 'Contoso' }],
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  groups = TWO_KIOSKS;
  inHeader(null);
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/scripts/group-target/preview') {
      const { target } = JSON.parse(String(init!.body)) as { target: { groupIds: string[] } };
      return respond({ data: {
        count: 1, previewDigest: 'a'.repeat(64), maxTargets: 500, organizations: [], osTypes: [], outsideSites: 0,
        groups: target.groupIds.map((groupId) => ({ groupId, count: 1, refused: false, execution: { source: 'members', memberCount: 1 } })),
      } });
    }
    if (url.startsWith('/device-groups/')) return respond({ data: [{ deviceId: 'd-1', hostname: 'ws-1', status: 'online', osType: 'windows' }], total: 1 });
    return respond({ data: groups });
  });
});
afterEach(() => { useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [] } as never); });

async function open(props: { orgId?: string } = {}) {
  const onExecute = vi.fn(() => new Promise<never>(() => {}));
  render(<ScriptExecutionModal script={script} devices={[]} isOpen onClose={vi.fn()} onExecute={onExecute} {...props} />);
  fireEvent.click(screen.getByTestId('run-target-mode-groups'));
  await screen.findByTestId(`group-checkbox-${groups[0]!.id}`);
  return onExecute;
}

const rows = (within_: HTMLElement = screen.getByTestId('group-target-picker')) =>
  within(within_).getAllByRole('checkbox').map((box) => box.getAttribute('data-testid')!.replace('group-checkbox-', ''));

async function ask(...ids: string[]) {
  for (const id of ids) fireEvent.click(screen.getByTestId(`group-checkbox-${id}`));
  await screen.findByTestId('group-summary');
  fireEvent.click(screen.getByRole('button', { name: 'Execute' }));
  return screen.findByTestId('group-confirm-text');
}
const names = () => within(screen.getByTestId('group-confirm-names')).getAllByRole('listitem').map((item) => item.textContent);

describe('the groups of a run say whose they are', () => {
  it('two groups of the same name are told apart by their organizations, also by a screen reader', async () => {
    await open();
    expect(screen.getByRole('checkbox', { name: /Kiosks\s*Acme/ })).toBe(screen.getByTestId('group-checkbox-k-acme'));
    expect(screen.getByRole('checkbox', { name: /Kiosks\s*Contoso/ })).toBe(screen.getByTestId('group-checkbox-k-contoso'));
  });

  it('the search finds the name of the organization', async () => {
    await open();
    fireEvent.change(screen.getByTestId('group-search'), { target: { value: 'contos' } });
    expect(rows()).toEqual(['k-contoso']);
  });

  it('an organization that is not known is said in words, never with its id; a partner-wide group keeps its badge', async () => {
    groups = [group('k-acme', 'Kiosks', 'org-a'), group('gone', 'Kiosks', 'org-gone'), group('wide', 'Laptops', null)];
    await open();
    expect(screen.getByTestId('group-org-gone')).toHaveTextContent('Unknown organization');
    expect(screen.getByTestId('group-target-picker')).not.toHaveTextContent('org-gone');
    expect(screen.getByTestId('group-owner-badge-wide')).toBeInTheDocument();
    expect(screen.queryByTestId('group-org-wide')).toBeNull();
    await ask('wide', 'gone');
    expect(names()).toEqual(['Laptops · All orgs', 'Kiosks · Unknown organization']);
  });

  it('names no organization where all groups belong to one', async () => {
    groups = [group('k-acme', 'Kiosks', 'org-a'), group('desk', 'Front desk', 'org-a')];
    await open({ orgId: 'org-a' });
    expect(screen.queryByTestId('group-org-k-acme')).toBeNull();
    await ask('k-acme');
    expect(names()).toEqual(['Kiosks']);
  });

  it('with an organization in the header its groups stand first under its name, and no other is left out', async () => {
    inHeader('org-a');
    await open();
    expect(rows(screen.getByRole('group', { name: 'Acme' }))).toEqual(['k-acme', 'desk']);
    expect(rows(screen.getByRole('group', { name: 'Other organizations' }))).toEqual(['k-contoso']);
    expect(rows()).toEqual(['k-acme', 'desk', 'k-contoso']);
  });

  it('says so when the organization in the header has no group and the list holds those of another one only', async () => {
    inHeader('org-a');
    groups = [group('k-contoso', 'Kiosks', 'org-b')];
    await open();
    expect(screen.queryByRole('group', { name: 'Acme' })).toBeNull();
    expect(rows(screen.getByRole('group', { name: 'Contoso' }))).toEqual(['k-contoso']);
    expect(screen.queryByTestId('group-org-k-contoso')).toBeNull();
  });

  it.each([[null], ['org-a']])('the one organization of all groups is said once above them, not in every row (header: %s)', async (header) => {
    inHeader(header);
    groups = [group('k-acme', 'Kiosks', 'org-a'), group('desk', 'Front desk', 'org-a')];
    await open();
    expect(rows(screen.getByRole('group', { name: 'Acme' }))).toEqual(['k-acme', 'desk']);
    expect(within(screen.getByTestId('group-target-picker')).getAllByText('Acme')).toHaveLength(1);
  });

  it('an organization that is not known is no heading where nothing has to be told apart', async () => {
    groups = [group('gone', 'Kiosks', 'org-gone')];
    await open();
    expect(rows()).toEqual(['gone']);
    expect(screen.getByTestId('group-target-picker')).not.toHaveTextContent('Unknown organization');
  });

  it.each([
    ['all organizations in the header', null, ['k-contoso', 'k-acme', 'desk', 'wide']],
    ['one organization in the header', 'org-a', ['k-acme', 'desk', 'k-contoso', 'wide']],
  ])('groups of all organizations stand under a heading of their own, with %s', async (_what, header, order) => {
    inHeader(header);
    groups = [group('k-contoso', 'Kiosks', 'org-b'), group('wide', 'Laptops', null), ...TWO_KIOSKS.slice(1)];
    await open();
    expect(rows(screen.getByRole('group', { name: 'All organizations' }))).toEqual(['wide']);
    expect(rows()).toEqual(order);
  });

  it('a search that leaves no group of all organizations leaves no heading for them', async () => {
    groups = [...TWO_KIOSKS, group('wide', 'Laptops', null)];
    await open();
    fireEvent.change(screen.getByTestId('group-search'), { target: { value: 'kiosks' } });
    expect(rows()).toEqual(['k-contoso', 'k-acme']);
    expect(screen.queryByRole('group', { name: 'All organizations' })).toBeNull();
  });

  it('the question names the chosen group and its organization, and what is sent stays the same', async () => {
    const onExecute = await open();
    const question = await ask('k-contoso');
    expect(question).toHaveTextContent('Run “Rotate token” on 1 device group as System.');
    expect(names()).toEqual(['Kiosks · Contoso']);
    expect(await screen.findByRole('button', { name: 'Confirm Execute' })).toHaveAccessibleDescription(expect.stringContaining('Kiosks · Contoso'));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Execute' }));
    expect(onExecute).toHaveBeenCalledWith('sc-1', { type: 'groups', groupIds: ['k-contoso'] }, {}, 'system');
  });

  it('a refusal for too many devices tells two groups of the same name apart', async () => {
    const onExecute = await open();
    onExecute.mockRejectedValue(new ActionError('x', 400, 'TOO_MANY_TARGETS', {
      count: 612, perGroupCounts: [{ id: 'k-acme', memberCount: 3 }, { id: 'k-contoso', memberCount: 400 }, { id: 'desk', memberCount: 300 }],
    }) as never);
    await ask('k-acme', 'k-contoso', 'desk');
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Execute' }));
    expect(await screen.findByTestId('script-execute-error'))
      .toHaveTextContent('Devices per group: Kiosks · Acme (3), Kiosks · Contoso (400), Front desk (300).');
  });

  it('of two groups with the same name the one that is gone is named with its organization', async () => {
    await open();
    for (const id of ['k-acme', 'k-contoso']) fireEvent.click(screen.getByTestId(`group-checkbox-${id}`));
    await screen.findByTestId('group-summary');
    groups = TWO_KIOSKS.slice(1);
    fireEvent.click(screen.getByRole('button', { name: 'Execute' }));
    expect(await screen.findByTestId('script-execute-error')).toHaveTextContent('access to it: Kiosks · Contoso. It was taken out');
  });

  it('names five of them all at once, and from six on the others after one press that leaves the question open', async () => {
    groups = Array.from({ length: 7 }, (_, i) => group(`g-${i + 1}`, `Group ${i + 1}`, i % 2 ? 'org-b' : 'org-a'));
    await open();
    await ask('g-1', 'g-2', 'g-3', 'g-4', 'g-5');
    expect(names()).toHaveLength(5);
    expect(screen.queryByTestId('group-confirm-more')).toBeNull();

    await ask('g-6', 'g-7');
    expect(names()).toHaveLength(5);
    const more = screen.getByRole('button', { name: 'and 2 more' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    more.focus();
    fireEvent.click(more);
    expect(names()).toHaveLength(7);
    expect(names().at(-1)).toBe('Group 7 · Acme');
    expect(more).toHaveAttribute('aria-expanded', 'true');
    expect(more).toHaveFocus();
    expect(await screen.findByRole('button', { name: 'Confirm Execute' })).toBeInTheDocument();
  });

  it('a name that arrives late is filled in, also in the open question', async () => {
    useOrgStore.setState({ organizations: [] } as never);
    await open();
    await ask('k-contoso');
    expect(names()).toEqual(['Kiosks · Unknown organization']);
    inHeader(null);
    await waitFor(() => expect(names()).toEqual(['Kiosks · Contoso']));
    // The names that are shown after a press are read out alone, not the whole question again.
    expect(screen.getByTestId('group-confirm-text').closest('[role="status"]')).toHaveAttribute('aria-atomic', 'false');
  });

  it('a chosen group keeps its name when the list cannot be read again', async () => {
    await open();
    fireEvent.click(screen.getByTestId('group-checkbox-k-contoso'));
    await screen.findByTestId('group-summary');
    fireEvent.click(screen.getByTestId('run-target-mode-devices'));
    const before = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) => (String(url).startsWith('/device-groups?') || url === '/device-groups' ? Promise.resolve(new Response('{}', { status: 500 })) : before(url, init)));
    fireEvent.click(screen.getByTestId('run-target-mode-groups'));
    await screen.findByTestId('group-list-error');
    expect(screen.queryByTestId('group-checkbox-k-contoso')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Execute' }));
    await screen.findByTestId('group-confirm-text');
    expect(names()).toEqual(['Kiosks · Contoso']);
  });
});

describe('the numbers of the run window', () => {
  it.each([...SUPPORTED_LOCALES])('%s: a number has a real plural, never "device(s)"', async (locale) => {
    await loadLocale(locale);
    const { scriptExecutionModal } = i18n.getResourceBundle(locale, 'scripts') as { scriptExecutionModal: object };
    const texts = JSON.stringify(scriptExecutionModal).match(/"(?:[^"\\]|\\.)*"/g)!;
    expect(texts.filter((text) => /\p{L}(\((?:s|es|e|n|en|lar)\)|\/i(?!\p{L}))/u.test(text))).toEqual([]);
  });

  it('one group, one device', async () => {
    cleanup();
    await open();
    expect(screen.getByTestId('group-checkbox-desk').closest('label')).toHaveTextContent('1 device');
    expect(screen.getByTestId('group-checkbox-desk').closest('label')).not.toHaveTextContent('1 devices');
    expect(screen.getAllByText('0 groups selected').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId('group-checkbox-desk'));
    expect(screen.getAllByText('1 group selected').length).toBeGreaterThan(0);
  });
});
