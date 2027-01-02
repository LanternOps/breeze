import '@/lib/i18n';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ScriptExecutionModal, { type Device } from './ScriptExecutionModal';
import type { Script } from './ScriptList';
import { fetchWithAuth } from '../../stores/auth';

const auth = vi.hoisted(() => ({ user: null, tokens: null as { accessToken: string } | null }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  getAmbientOrgId: () => null,
  useAuthStore: (selector: (s: typeof auth) => unknown) => selector(auth),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const script: Script = {
  id: 'sc-1', name: 'Rotate token', language: 'powershell', category: 'Maintenance', osTypes: ['windows'],
  createdAt: '2026-08-13T00:00:00.000Z', updatedAt: '2026-08-13T00:00:00.000Z',
};
const devices: Device[] = [{ id: 'd-1', hostname: 'ws-01', os: 'windows', status: 'online', siteId: 's-1', siteName: 'HQ' }];
const groups = [
  { id: 'g-ok', name: 'Front desk', type: 'static', deviceCount: 1 },
  { id: 'g-named', name: 'Named hosts', type: 'dynamic', deviceCount: 2 },
];
const members: Record<string, string[]> = { 'g-ok': ['d-1'], 'g-named': ['d-2', 'd-3'] };

const respond = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let verdictStatus = 200;

type Execution = { source: string; memberCount: number; admitted?: number };

/** The server's preview: a refused group adds no device, a reviewed one its admitted devices. */
function preview(init: RequestInit | undefined, executionOf: (groupId: string) => Execution) {
  const { target } = JSON.parse(String(init!.body)) as { target: { groupIds: string[] } };
  const chosen = target.groupIds.map((groupId) => {
    const execution = executionOf(groupId);
    const refused = execution.source === 'refused';
    return { groupId, count: refused ? 0 : execution.admitted ?? execution.memberCount, refused, execution };
  });
  const count = chosen.reduce((sum, group) => sum + group.count, 0);
  return respond({ data: {
    count, previewDigest: count ? 'a'.repeat(64) : null, maxTargets: 500, groups: chosen, organizations: [], osTypes: [], outsideSites: 0,
  } });
}

beforeEach(() => {
  vi.clearAllMocks();
  verdictStatus = 200;
  auth.tokens = null;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/scripts/group-target/preview') {
      // Where the verdicts cannot be read, the preview still answers, and takes the group.
      return preview(init, (id) => ({ source: id === 'g-named' && verdictStatus === 200 ? 'refused' : 'members', memberCount: members[id]!.length }));
    }
    if (url === '/groups/execution-verdicts') {
      const { groupIds } = JSON.parse(String(init!.body)) as { groupIds: string[] };
      return respond({
        data: groupIds.map((groupId) => ({
          groupId,
          execution: groupId === 'g-named'
            ? { source: 'refused', reason: 'refused_fields', fields: ['hostname'], causeGroupId: groupId, memberCount: 2 }
            : { source: 'members', memberCount: 1 },
        })),
      }, verdictStatus);
    }
    const match = url.match(/^\/device-groups\/([^/]+)\/devices/);
    if (match) {
      return respond({ data: members[match[1]!]!.map((deviceId) => ({ deviceId, hostname: deviceId, status: 'online', osType: 'windows' })) });
    }
    return respond({ data: groups });
  });
});

async function choose(id: string) {
  render(<ScriptExecutionModal script={script} devices={devices} isOpen onClose={vi.fn()} onExecute={vi.fn()} />);
  fireEvent.click(screen.getByTestId('run-target-mode-groups'));
  fireEvent.click(await screen.findByTestId(`group-checkbox-${id}`));
}

const summary = () => screen.getByTestId('group-summary').textContent;
const execute = () => screen.getByText('Execute').closest('button') as HTMLButtonElement;

describe('script run group verdicts', () => {
  it('shows the notice and does not offer a run that would reach no chosen group', async () => {
    await choose('g-named');
    expect((await screen.findByTestId('group-execution-notice-g-named')).textContent).toContain('Hostname');
    await waitFor(() => expect(summary()).toContain('0 unique device'));
    await waitFor(() => expect(execute().getAttribute('aria-disabled')).toBe('true'));
  });

  it('keeps the run button when another chosen group runs, and counts only that group', async () => {
    await choose('g-named');
    fireEvent.click(screen.getByTestId('group-checkbox-g-ok'));
    await screen.findByTestId('group-execution-notice-g-named');
    await waitFor(() => expect(summary()).toContain('1 unique device'));
    expect(screen.queryByTestId('group-execution-notice-g-ok')).toBeNull();
    expect(execute().getAttribute('aria-disabled')).toBeNull();
  });

  it('words a refusal that names no deciding group neutrally and does not count the group', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => url === '/groups/execution-verdicts'
      ? respond({ data: [{ groupId: 'g-named', execution: { source: 'refused', reason: 'unavailable', fields: [], memberCount: 2 } }] })
      : base(url, init));
    await choose('g-named');
    expect((await screen.findByTestId('group-execution-notice-g-named')).textContent).toContain('This group cannot be resolved: it, or a group its rules reference, is not available to you here. Review the groups its rules reference.');
    await waitFor(() => expect(summary()).toContain('0 unique device'));
  });

  it('does not hold the run back when the verdict cannot be read', async () => {
    verdictStatus = 500;
    await choose('g-named');
    await waitFor(() => expect(summary()).toContain('2 unique device'));
    expect(screen.queryByTestId('group-execution-notice-g-named')).toBeNull();
    expect(execute().getAttribute('aria-disabled')).toBeNull();
  });

  it('gives the reason of a newer preview over an older verdict, in both directions', async () => {
    const base = fetchMock.getMockImplementation()!;
    let refusedNow = true;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/groups/execution-verdicts') {
        return respond({ data: [
          { groupId: 'g-ok', execution: { source: 'members', memberCount: 1 } },
          { groupId: 'g-named', execution: { source: 'refused', reason: 'refused_fields', fields: ['hostname'], causeGroupId: 'g-named', memberCount: 2 } },
        ] });
      }
      if (url === '/scripts/group-target/preview') {
        return preview(init, (id) => (id === 'g-ok' && refusedNow
          ? { source: 'refused', reason: 'refused_fields', fields: ['hostname'], memberCount: 1 } as Execution
          : { source: 'members', memberCount: members[id]!.length }));
      }
      return base(url, init);
    });
    await choose('g-ok');
    expect((await screen.findByTestId('group-execution-notice-g-ok')).textContent).toContain('Hostname');
    await waitFor(() => expect(execute().getAttribute('aria-disabled')).toBe('true'));

    refusedNow = false;
    fireEvent.click(screen.getByTestId('group-checkbox-g-named'));
    await waitFor(() => expect(summary()).toContain('3 unique device'));
    expect(screen.queryByTestId('group-execution-notice-g-named')).toBeNull();
    expect(execute().getAttribute('aria-disabled')).toBeNull();
  });

  it("gives the preview's reason when only the verdict cannot be read", async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/groups/execution-verdicts') return respond({ error: 'boom' }, 500);
      if (url === '/scripts/group-target/preview') {
        return preview(init, () => ({ source: 'refused', reason: 'refused_fields', fields: ['hostname'], memberCount: 2 } as Execution));
      }
      return base(url, init);
    });
    await choose('g-named');
    expect((await screen.findByTestId('group-execution-notice-g-named')).textContent).toContain('Hostname');
    await waitFor(() => expect(execute().getAttribute('aria-disabled')).toBe('true'));
  });
});

describe('script run reviewed-group notice', () => {
  const admissions = { source: 'admissions', memberCount: 5, admitted: 2, proposed: 3, removalProposed: 0 };
  beforeEach(() => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/scripts/group-target/preview') return preview(init, () => admissions);
      if (url === '/groups/execution-verdicts') {
        const { groupIds } = JSON.parse(String(init!.body)) as { groupIds: string[] };
        return respond({ data: groupIds.map((groupId) => ({ groupId, execution: admissions })) });
      }
      const match = url.match(/^\/device-groups\/([^/]+)\/devices/);
      if (match) return respond({ data: [{ deviceId: 'd-1', hostname: 'd-1', status: 'online', osType: 'windows' }] });
      return respond({ data: [
        { id: 'g-rev', name: 'Reviewed', type: 'dynamic', deviceCount: 5, orgId: 'o-1', ownerScope: 'organization' },
        { id: 'g-prev', name: 'Partner reviewed', type: 'dynamic', deviceCount: 5, orgId: null, ownerScope: 'partner' },
      ] });
    });
  });

  it('links an organization group to its review list', async () => {
    await choose('g-rev');
    const notice = await screen.findByTestId('group-execution-notice-g-rev');
    expect(notice.textContent).toContain('Runs on 2 admitted devices');
    expect(notice.querySelector('[data-testid="group-execution-review-link"]')).not.toBeNull();
  });

  it('counts the admitted devices, not every member', async () => {
    await choose('g-rev');
    await waitFor(() => expect(summary()).toContain('2 unique device'));
  });

  it('says only the number for a group with an admitted and a not admitted member', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/scripts/group-target/preview') return preview(init, () => ({ source: 'admissions', memberCount: 2, admitted: 1 }));
      if (/^\/device-groups\/[^/]+\/devices/.test(url)) {
        return respond({ data: [
          { deviceId: 'd-1', hostname: 'd-1', status: 'online', osType: 'windows' },
          { deviceId: 'd-2', hostname: 'd-2', status: 'offline', osType: 'windows' },
        ] });
      }
      return base(url, init);
    });
    await choose('g-rev');
    await waitFor(() => expect(summary()).toContain('1 unique device'));
    expect(summary()).not.toMatch(/can run this script|offline/);
    fireEvent.click(execute());
    const confirm = await screen.findByTestId('group-confirm-text');
    // Whether the admitted device is online is not known: no number, and no promise.
    expect(confirm.textContent).not.toMatch(/immediately|\d offline/);
    expect(confirm.textContent).toContain('offline devices run when they come back online');
  });

  it('links a partner-wide group to its review list, not for a person of one organization', async () => {
    auth.tokens = { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner' }))}.y` };
    await choose('g-prev');
    expect((await screen.findByTestId('group-execution-notice-g-prev')).querySelector('[data-testid="group-execution-review-link"]')).not.toBeNull();
    cleanup();
    auth.tokens = { accessToken: `x.${btoa(JSON.stringify({ scope: 'organization' }))}.y` };
    await choose('g-prev');
    const notice = await screen.findByTestId('group-execution-notice-g-prev');
    expect(notice.textContent).toContain('Runs on 2 admitted devices');
    expect(notice.querySelector('[data-testid="group-execution-review-link"]')).toBeNull();
  });
});
