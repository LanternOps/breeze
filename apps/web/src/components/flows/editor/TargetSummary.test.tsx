/** The devices of a flow that is only read, in words. */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeploymentTargetConfig, FlowFormValues } from '@breeze/shared';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth }));

import { FlowFormView } from './FlowFormView';
import { resetFlowLookups } from '../flowLookups';

const PC = '66666666-6666-4666-8666-666666666661';
const HIDDEN = '66666666-6666-4666-8666-666666666662';
const GROUP = '44444444-4444-4444-8444-444444444444';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const devicePage = (rows: unknown[]) => json({ data: rows, page: { nextCursor: null, returned: rows.length, total: rows.length, hasMore: false, observedAt: '' } });
const answers: Record<string, () => Response> = {};

function open(target: DeploymentTargetConfig, partnerWide = false) {
  const values: FlowFormValues = {
    name: 'Nightly', triggers: [], quietPeriodMinutes: 60, target: { kind: 'target', target },
    actions: [{ type: 'run_script', scriptId: '33333333-3333-4333-8333-333333333333', whenOffline: 'queue' }], onFailure: { mode: 'stop' },
  };
  render(<FlowFormView values={values} onChange={vi.fn()} partnerWide={partnerWide} issues={[]} orgId={partnerWide ? undefined : 'org-1'} readOnly />);
  return screen.getByTestId('flow-form-target-readonly');
}

beforeEach(() => {
  resetFlowLookups();
  answers['/devices/options'] = () => devicePage([
    { id: PC, hostname: 'pc-1', displayName: 'Front desk', osType: 'windows', status: 'online', siteId: null, siteName: null },
    { id: 'someone-else', hostname: 'not-chosen', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null },
  ]);
  answers['/device-groups'] = () => json({ data: [{ id: GROUP, name: 'Servers' }] });
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => (Object.entries(answers).find(([path]) => url.startsWith(path))?.[1] ?? (() => json({ data: [] })))());
});

describe('the devices of an enabled flow', () => {
  it('are named and linked; one the person may not see is counted, not named', async () => {
    const summary = open({ type: 'devices', deviceIds: [PC, HIDDEN] });
    expect(await within(summary).findByRole('link', { name: 'Front desk (pc-1)' })).toHaveAttribute('href', `/devices/${PC}`);
    expect(summary).toHaveTextContent('2 devices selected');
    expect(summary).toHaveTextContent('1 device was removed or is not visible to you.');
    expect(summary).not.toHaveTextContent(HIDDEN);
    expect(summary).not.toHaveTextContent('not-chosen');
    expect(summary.textContent).not.toContain('deviceIds');
    expect(fetchWithAuth.mock.calls.find(([u]) => u.startsWith('/devices/options'))![0]).toContain('orgId=org-1');
  });

  it('a failed read is not "you cannot see them", and Retry can be pressed', async () => {
    const good = answers['/devices/options']!;
    answers['/devices/options'] = () => json({}, 500);
    const summary = open({ type: 'devices', deviceIds: [PC] });
    const retry = await within(summary).findByRole('button', { name: /retry|try again/i });
    expect(summary).not.toHaveTextContent('not visible to you');
    expect(retry).toBeEnabled();
    answers['/devices/options'] = good;
    fireEvent.click(retry);
    expect(await within(summary).findByRole('link', { name: 'Front desk (pc-1)' })).toBeInTheDocument();
  });

  it('groups are named', async () => {
    const summary = open({ type: 'groups', groupIds: [GROUP, 'gone'] });
    expect(await within(summary).findByText('Servers')).toBeInTheDocument();
    expect(summary).toHaveTextContent('1 device group was removed or is not visible to you.');
    expect(summary).not.toHaveTextContent('gone');
  });

  it("groups for all organizations are read without the header's organization", async () => {
    open({ type: 'groups', groupIds: [GROUP] }, true);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/device-groups?ownerScope=partner', expect.objectContaining({ skipOrgIdInjection: true })));
  });

  it('all devices and a filter are said in words', async () => {
    expect(open({ type: 'all' })).toHaveTextContent('Targets all managed devices');
    document.body.innerHTML = '';
    const summary = open({ type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } });
    await waitFor(() => expect(within(summary).getAllByRole('listitem')).toHaveLength(1));
    expect(summary.textContent).toMatch(/windows/i);
    expect(summary.textContent).not.toContain('conditions');
  });

  it('a site or an organization the person may not see is said to be unknown, without its id', async () => {
    answers['/orgs/sites'] = () => json({ data: [{ id: 'site-1', name: 'Main office' }], pagination: { total: 1 } });
    const summary = open({ type: 'filter', filter: { operator: 'AND', conditions: [
      { field: 'siteId', operator: 'in', value: ['site-1', HIDDEN] },
      { field: 'orgId', operator: 'equals', value: GROUP },
    ] } });
    await waitFor(() => expect(summary).toHaveTextContent('Main office, Unknown site'));
    expect(summary).toHaveTextContent('Unknown organization');
    expect(summary).not.toHaveTextContent(HIDDEN);
    expect(summary).not.toHaveTextContent(GROUP);
  });
});
