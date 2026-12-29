/** The question before a flow is enabled or run names the number the target picker shows. */
import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { compileFlowForm, type FlowFormTarget } from '@breeze/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const net = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async () => ({ ...(await vi.importActual<object>('../../stores/auth')), fetchWithAuth: net.fetchWithAuth }));

import { useOrgStore, type Organization } from '../../stores/orgStore';
import { FlowEnableDialog } from './FlowEnableDialog';
import { FlowRunDialog } from './FlowRunDialog';

const SCRIPT = '33333333-3333-4333-8333-333333333333';
const GROUP = '44444444-4444-4444-8444-444444444444';
const A = '11111111-1111-4111-8111-111111111111';
const FILTER = { operator: 'AND' as const, conditions: [{ field: 'osType', operator: 'equals' as const, value: 'windows' }] };
const ALL: FlowFormTarget = { kind: 'target', target: { type: 'all' } };

const flow = (target: FlowFormTarget, ownerScope: 'organization' | 'partner' = 'partner') => ({
  id: 'f1', ownerScope, orgId: ownerScope === 'partner' ? null : A, definitionVersion: 1, status: 'draft', preApprovedStepIds: [],
  definition: compileFlowForm({
    name: 'Nightly', quietPeriodMinutes: 60, target, onFailure: { mode: 'stop' },
    triggers: [target.kind === 'trigger_device' ? { kind: 'event', eventType: 'alert.triggered', filter: {} } : { kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }],
    actions: [{ type: 'run_script', scriptId: SCRIPT, whenOffline: 'queue' }],
  }),
}) as never;
const validation = { valid: true, effectiveTier: 1, issues: [], steps: [] } as never;
const enable = (f: never) => render(<FlowEnableDialog open flow={f} validation={validation} onClose={vi.fn()} onEnabled={vi.fn()} />);
const asked = () => net.fetchWithAuth.mock.calls.map(([url, init]) => ({ url: String(url), init }));

beforeEach(() => {
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: A, name: 'Acme', status: 'active' }] as Organization[], organizationsLoaded: true });
  const answer = { organizationCount: 9, partial: false };
  net.fetchWithAuth.mockReset().mockImplementation(async (url: string) => new Response(JSON.stringify(
    url.startsWith('/filters/preview')
      ? { data: { totalCount: 30, devices: [], ...answer } }
      : { data: [], page: { total: url.includes('orgId=') ? 4 : 412, nextCursor: null, returned: 0, hasMore: false, observedAt: '', ...answer } },
  )));
});

describe('before enabling a flow', () => {
  it('names the devices of all organizations', async () => {
    enable(flow(ALL));
    expect((await screen.findByTestId('target-count')).textContent).toBe('412 devices in 9 organizations');
    expect(asked()[0]!.init.skipOrgIdInjection).toBe(true);
  });

  it('counts a filter as a run would', async () => {
    enable(flow({ kind: 'target', target: { type: 'filter', filter: FILTER } }));
    expect((await screen.findByTestId('target-count')).textContent).toBe('30 devices in 9 organizations');
    expect(JSON.parse(asked()[0]!.init.body)).toMatchObject({ forRun: true, owner: 'partner', conditions: FILTER });
  });

  it('counts the devices of its own organization, not of the header', async () => {
    enable(flow(ALL, 'organization'));
    expect((await screen.findByTestId('target-count')).textContent).toBe('4 devices');
    expect(asked()[0]!.url).toContain(`orgId=${A}`);
  });

  it('leaves out quarantined devices, which take no command', async () => {
    enable(flow(ALL));
    await screen.findByTestId('target-count');
    expect(asked()[0]!.url).toContain('excludeStatus=quarantined');
  });

  it('says how many groups are chosen, without a read', () => {
    enable(flow({ kind: 'target', target: { type: 'groups', groupIds: [GROUP] } }));
    expect(screen.getByTestId('flow-target-count')).toHaveTextContent('1 group selected');
    expect(asked()).toHaveLength(0);
  });

  it.each<[string, FlowFormTarget]>([
    ['the device of an event', { kind: 'trigger_device' }],
    ['a filter target without its filter', { kind: 'target', target: { type: 'filter' } }],
    ['a value the run fills in', { kind: 'target', target: { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: '{{trigger.payload.siteId}}' }] } } }],
  ])('says nothing about a number it cannot know: %s', (_name, target) => {
    enable(flow(target));
    expect(screen.queryByTestId('flow-target-count')).toBeNull();
  });

  it('a failed count says so and does not hold the button', async () => {
    net.fetchWithAuth.mockResolvedValue(new Response('{}', { status: 500 }));
    enable(flow(ALL));
    expect(await screen.findByTestId('target-count-error-retry')).toBeInTheDocument();
    expect(screen.getByTestId('flow-enable-confirm')).toBeEnabled();
  });
});

describe('before running a flow of all organizations', () => {
  it('names the devices of the organization it is run for, once chosen', async () => {
    render(<FlowRunDialog open flow={flow(ALL)} onClose={vi.fn()} />);
    expect(screen.queryByTestId('flow-target-count')).toBeNull();
    fireEvent.change(screen.getByTestId('flow-run-org'), { target: { value: A } });
    expect((await screen.findByTestId('target-count')).textContent).toBe('4 devices');
    expect(asked().every(({ url }) => url.includes(`orgId=${A}`))).toBe(true);
  });
});
