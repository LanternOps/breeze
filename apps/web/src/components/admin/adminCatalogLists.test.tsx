/**
 * What the three catalogs of platform administration ask the server, offer and say. Written on the tables these
 * pages had before they used the shared list, and the same since: a row's action is found by its words, as a button
 * of the row or in its menu.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));
vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth }));
vi.mock('../shared/Toast', () => ({ showToast }));

import { useAuthStore } from '../../stores/auth';
import { answer, catalogEntry, serve, writesOf } from './adminPagesTestServer';
import MonitorConversionAdmin from './MonitorConversionAdmin';
import PatchAdvisoriesAdmin from './PatchAdvisoriesAdmin';
import ThirdPartyCatalog from './ThirdPartyCatalog';

const rowOf = async (text: string): Promise<HTMLElement> => {
  const cell = (await screen.findAllByText(text)).find((el) => el.closest('tr'));
  return cell!.closest('tr')!;
};
const menuOf = (row: HTMLElement) => within(row).queryByRole('button', { name: /^Actions for/ });

/** The words of every action the row offers, in order, without the name of the row. */
async function offered(text: string): Promise<string[]> {
  const row = await rowOf(text);
  const trigger = menuOf(row);
  const words = within(row).queryAllByRole('button').filter((el) => el !== trigger).map((el) => el.textContent || el.getAttribute('aria-label') || '');
  if (trigger) {
    fireEvent.click(trigger);
    words.push(...(await screen.findAllByRole('menuitem')).map((el) => el.textContent ?? ''));
    fireEvent.click(trigger);
  }
  return words.sort();
}

async function press(text: string, action: RegExp) {
  const row = await rowOf(text);
  const direct = within(row).queryByRole('button', { name: action });
  if (direct) return fireEvent.click(direct);
  fireEvent.click(menuOf(row)!);
  return fireEvent.click(await screen.findByRole('menuitem', { name: action }));
}
const readsOf = (address: string) => fetchWithAuth.mock.calls.filter(([url, init]) => String(url).startsWith(address) && !(init as RequestInit | undefined)?.method);
const bodyOf = (call: unknown[]) => JSON.parse(String((call[1] as RequestInit).body));

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/admin');
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
});

describe('the third-party catalog, as before', () => {
  const untested = { ...catalogEntry, id: 'app-2', friendlyName: 'Untested App', packageId: 'Untested.App', breezeTested: false, homepageUrl: null };
  const show = (written?: () => Response) => {
    serve(fetchWithAuth, { '/third-party-catalog': { items: [catalogEntry, untested], total: 2 } }, written);
    render(<ThirdPartyCatalog />);
  };

  it('offers the test only on an entry that Breeze tests', async () => {
    show();
    expect(await offered('Example App')).toEqual(['Delete', 'Edit', 'Re-test']);
    expect(await offered('Untested App')).toEqual(['Delete', 'Edit']);
  });

  it('shows the columns in this order', async () => {
    show();
    const row = await rowOf('Example App');
    const heads = within(row.closest('table')!).getAllByRole('columnheader').slice(0, 6).map((el) => (el.querySelector('button') ?? el).firstChild?.textContent);
    expect(heads).toEqual(['Vendor', 'Package', 'Winget ID', 'Severity', 'Status', 'Last test']);
  });

  it('asks before a delete, with the name and the package, and sends one request', async () => {
    show();
    await press('Example App', /^Delete/);
    const box = await screen.findByRole('dialog', { name: 'Delete Example App from the catalog?' });
    expect(box).toHaveTextContent('Example App (Example.App) is removed for every customer on this server. Patches for it lose the name and severity this entry gave them.');
    expect(writesOf(fetchWithAuth)).toEqual([]);
    fireEvent.click(within(box).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(writesOf(fetchWithAuth)).toEqual([['/third-party-catalog/app-1', { method: 'DELETE' }]]));
  });

  it('sends the search and the filter of its address to the server', async () => {
    window.history.replaceState(null, '', '/admin/third-party-catalog#q=fire%20fox');
    show();
    await rowOf('Example App');
    fireEvent.click(screen.getByTestId('catalog-filter-tested'));
    await waitFor(() => {
      const params = new URL(String(readsOf('/third-party-catalog').at(-1)![0]), 'http://x').searchParams;
      expect([params.get('search'), params.get('breezeTested')]).toEqual(['fire fox', 'true']);
    });
  });

  it('tells a person who is no platform administrator, in place of the list', async () => {
    fetchWithAuth.mockResolvedValue(answer({ error: 'no' }, 403));
    render(<ThirdPartyCatalog />);
    expect(await screen.findByTestId('catalog-requires-platform-admin')).toHaveTextContent('Only platform administrators can open this page.');
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('the patch advisories, as before', () => {
  const ADDRESS = '/admin/patch-advisories';
  const advisory = (over: Record<string, unknown>) => ({
    id: 'a1', origin: 'instance', provider: 'winget', packageId: 'Zoom.Zoom', version: '6.4.1', severity: 'removes_app', failureClass: null, state: 'candidate',
    firstFlaggedAt: '2026-12-18T10:00:00.000Z', activatedAt: null, expiresAt: '2027-01-10T10:00:00.000Z', withdrawnAt: null, withdrawalReason: null,
    publishState: 'none', reviewedBy: null, counts: { windowDays: 14, partners: 4, devices: 37, attempts: 41 }, ...over,
  });
  const ROWS = [
    advisory({}),
    advisory({ id: 'a2', packageId: 'Own.Active', state: 'active' }),
    advisory({ id: 'a3', packageId: 'Feed.Active', state: 'active', origin: 'feed' }),
    advisory({ id: 'a4', packageId: 'Own.Approved', state: 'active', publishState: 'approved' }),
    advisory({ id: 'a5', packageId: 'Old.Approved', state: 'expired', publishState: 'approved' }),
    advisory({ id: 'a6', packageId: 'Gone.App', state: 'withdrawn', withdrawalReason: 'not reproducible' }),
  ];
  const show = (written?: () => Response) => {
    serve(fetchWithAuth, { [ADDRESS]: { data: ROWS, pagination: { total: ROWS.length, limit: 50, offset: 0 } } }, written);
    render(<PatchAdvisoriesAdmin />);
  };

  it('offers each action in the states that take it, and nothing on the others', async () => {
    show();
    expect(await offered('Zoom.Zoom')).toEqual(['Activate']);
    expect(await offered('Own.Active')).toEqual(['Approve for publication', 'Withdraw']);
    expect(await offered('Feed.Active')).toEqual(['Withdraw']);
    expect(await offered('Own.Approved')).toEqual(['Revoke approval', 'Withdraw']);
    expect(await offered('Old.Approved')).toEqual(['Revoke approval']);
    expect(await offered('Gone.App')).toEqual([]);
  });

  it('shows the columns in this order', async () => {
    show();
    const row = await rowOf('Zoom.Zoom');
    const heads = within(row.closest('table')!).getAllByRole('columnheader').slice(0, 7).map((el) => (el.querySelector('button') ?? el).firstChild?.textContent);
    expect(heads).toEqual(['Package', 'Version', 'Severity', 'State', 'Partners', 'Devices', 'Expires']);
  });

  it('asks before it activates, sends one request and says that it worked', async () => {
    show();
    await press('Zoom.Zoom', /^Activate/);
    const box = await screen.findByRole('dialog', { name: 'Activate this advisory?' });
    expect(box).toHaveTextContent('Zoom.Zoom 6.4.1 will show as a Breeze advisory to every partner that has this package in its fleet.');
    expect(writesOf(fetchWithAuth)).toEqual([]);
    fireEvent.click(within(box).getByRole('button', { name: 'Activate' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Activated advisory for Zoom.Zoom 6.4.1' }));
    expect(writesOf(fetchWithAuth)).toEqual([[`${ADDRESS}/a1/activate`, { method: 'POST', skipOrgIdInjection: true, headers: { 'Content-Type': 'application/json' } }]]);
  });

  it('asks before it approves for publication, and not before it revokes', async () => {
    show();
    await press('Own.Active', /^Approve/);
    const box = await screen.findByRole('dialog', { name: 'Approve this advisory for publication?' });
    expect(box).toHaveTextContent('Own.Active 6.4.1 will be included the next time the signed advisory feed is published. Every Breeze install that pulls the feed will then hold this version.');
    fireEvent.click(within(box).getByRole('button', { name: 'Approve for publication' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Approved advisory for publication: Own.Active 6.4.1' }));
    await press('Old.Approved', /^Revoke/);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Revoked publication approval for Old.Approved 6.4.1' }));
    expect(writesOf(fetchWithAuth).map((call) => [call[0], bodyOf(call)])).toEqual([
      [`${ADDRESS}/a2/publish-approval`, { approved: true }], [`${ADDRESS}/a5/publish-approval`, { approved: false }],
    ]);
  });

  it('withdraws only with a reason, and sends it', async () => {
    show();
    await press('Feed.Active', /^Withdraw/);
    const box = await screen.findByRole('dialog', { name: 'Withdraw this advisory' });
    expect(box).toHaveTextContent('Feed.Active 6.4.1 stops showing to partners. Say why, for the audit log.');
    expect(within(box).getByTestId('patch-advisory-withdraw-submit')).toBeDisabled();
    fireEvent.change(within(box).getByLabelText('Reason'), { target: { value: ' fixed upstream ' } });
    fireEvent.click(within(box).getByTestId('patch-advisory-withdraw-submit'));
    await waitFor(() => expect(writesOf(fetchWithAuth)).toHaveLength(1));
    expect([writesOf(fetchWithAuth)[0]![0], bodyOf(writesOf(fetchWithAuth)[0]!)]).toEqual([`${ADDRESS}/a3/withdraw`, { reason: 'fixed upstream' }]);
  });

  it('reads the list without the organization that is selected', async () => {
    show();
    await rowOf('Zoom.Zoom');
    for (const [, init] of readsOf(ADDRESS)) expect(init).toMatchObject({ skipOrgIdInjection: true });
  });

  it('tells a person who is no platform administrator, in place of the page', async () => {
    fetchWithAuth.mockResolvedValue(answer({ error: 'no' }, 403));
    render(<PatchAdvisoriesAdmin />);
    expect(await screen.findByTestId('patch-advisories-unauthorized')).toHaveTextContent('Only platform administrators can open this page.');
    expect(screen.queryByRole('table')).toBeNull();
  });
});

describe('the monitor conversion, as before', () => {
  const ADDRESS = '/admin/monitor-conversion/partners';
  const PREVIEW = {
    partnerId: 'p1', previewHash: 'h1', rows: 5, policies: 2, convertible: 4,
    unconvertible: [{ sourceTable: 'alert_templates', sourceId: 's1', name: 'Nested rule', reason: 'unconvertible:nested_group', policyId: null, policyName: null }],
  };
  const show = () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url === ADDRESS) return answer({ data: [{ partnerId: 'p1', partnerName: 'Acme', pendingRows: 3, pendingPolicies: 1 }] });
      return answer({ data: url.endsWith('/preview') ? PREVIEW : { policies: 2, converted: 4, unconvertible: 1 } });
    });
    render(<MonitorConversionAdmin />);
  };

  it('offers one action, and shows the columns in this order', async () => {
    show();
    expect(await offered('Acme')).toEqual(['Preview']);
    const table = (await rowOf('Acme')).closest('table')!;
    expect(within(table).getAllByRole('columnheader').slice(0, 4).map((el) => (el.querySelector('button') ?? el).firstChild?.textContent)).toEqual(['Partner', 'Pending rows', 'Pending policies', 'Last result']);
  });

  it('converts only after the preview was shown and confirmed, and keeps the result in the row', async () => {
    show();
    await press('Acme', /^Preview/);
    const question = await screen.findByTestId('admin-conversion-confirm');
    expect(question).toHaveTextContent('5 rows across 2 policies; 4 convertible.');
    expect(question).toHaveTextContent(/Standalone.*Nested rule/);
    expect(question).toHaveTextContent('Unconvertible sources remain for review or manual retirement now. A future release processes leftovers.');
    expect(writesOf(fetchWithAuth)).toEqual([[`${ADDRESS}/p1/preview`, { method: 'POST' }]]);
    fireEvent.click(screen.getByRole('button', { name: 'Convert reviewed scope' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Conversion complete' }));
    expect(writesOf(fetchWithAuth)[1]).toEqual([`${ADDRESS}/p1/convert`, { method: 'POST', body: JSON.stringify({ previewHash: 'h1' }) }]);
    await waitFor(async () => expect(await rowOf('Acme')).toHaveTextContent('Converted 4 · 1 unconvertible'));
    expect(screen.queryByTestId('admin-conversion-confirm')).toBeNull();
  });

  it('a no sends nothing', async () => {
    show();
    await press('Acme', /^Preview/);
    await screen.findByTestId('admin-conversion-confirm');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('admin-conversion-confirm')).toBeNull());
    expect(writesOf(fetchWithAuth)).toHaveLength(1);
  });

  it('tells a person who is no platform administrator', async () => {
    fetchWithAuth.mockResolvedValue(answer({ error: 'no' }, 403));
    render(<MonitorConversionAdmin />);
    expect(await screen.findByText('Platform administrator required')).toBeInTheDocument();
    expect(screen.queryByText('Acme')).toBeNull();
  });
});
