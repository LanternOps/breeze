import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The lists of the Remote access tab, and what a person who may only look is offered. */

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
}));
import { useAuthStore } from '../../stores/auth';
import OrgRemoteAccessSettings from './OrgRemoteAccessSettings';

const signIn = (...grants: string[]) => useAuthStore.setState({
  user: { id: 'u-1', permissions: grants.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } as never,
});
const rule = (n: number, over: Record<string, unknown> = {}) => ({
  id: `r-${n}`, siteId: 'site-1', pattern: `10.0.0.${n}:443`, description: `Rule ${n}`, source: 'manual', enabled: true, ...over,
});
const tunnel = (n: number, over: Record<string, unknown> = {}) => ({
  id: `t-${n}`, siteId: 'site-1', type: 'vnc', targetHost: `10.0.0.${n}`, targetPort: 5900, deviceId: `d-${n}`, deviceName: `PC-${n}`,
  startedAt: new Date(Date.now() - n * 60_000).toISOString(), createdAt: new Date().toISOString(), ...over,
});
let rules: unknown[];
let tunnels: unknown[];
beforeEach(() => {
  signIn('*:*');
  rules = [rule(1)];
  tunnels = [tunnel(1)];
  fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
    new Response(JSON.stringify(url.startsWith('/tunnels/allowlist') ? { rules } : { tunnels }), { status: 200 }));
});
const open = async (sites = [{ id: 'site-1', name: 'HQ' }]) => {
  render(<OrgRemoteAccessSettings orgId="org-1" sites={sites} />);
  fireEvent.click(await screen.findByRole('button', { name: /^HQ/ }));
  await screen.findByText('10.0.0.1:443');
};
const patterns = () => screen.getAllByText(/^10\.0\.0\.\d+:443$/).map((el) => el.textContent!.split(':')[0]!.split('.')[3]);
const devices = () => screen.getAllByRole('link', { name: /^PC-/ }).map((el) => el.textContent);

describe('OrgRemoteAccessSettings lists', () => {
  it('sorts the rules of a site and has pages', async () => {
    rules = Array.from({ length: 60 }, (_, i) => rule(i + 1, { description: `D${100 - i}` }));
    await open();
    expect(patterns()).toHaveLength(50);
    fireEvent.click(screen.getByTestId('remote-access-rules-site-1-pager-next'));
    expect(patterns()).toHaveLength(10);
    fireEvent.click(screen.getByTestId('remote-access-rules-site-1-sort-description'));
    expect(patterns()[0]).toBe('60');
  });

  it('sorts the open tunnels of a site, the shortest first', async () => {
    tunnels = [tunnel(2), tunnel(3), tunnel(1)];
    await open();
    expect(devices()).toEqual(['PC-2', 'PC-3', 'PC-1']);
    fireEvent.click(screen.getByTestId('remote-access-tunnels-site-1-sort-duration'));
    expect(devices()).toEqual(['PC-1', 'PC-2', 'PC-3']);
  });

  it('says that older tunnels are left out, and offers no order over a part of them', async () => {
    tunnels = Array.from({ length: 100 }, (_, i) => tunnel(i + 1));
    await open();
    expect(screen.getByText(/Only the 100 newest tunnels are read/)).toBeInTheDocument();
    expect(screen.queryByTestId('remote-access-tunnels-site-1-sort-device')).toBeNull();
  });

  it('says so too where none of the newest tunnels is of this site', async () => {
    tunnels = Array.from({ length: 100 }, (_, i) => tunnel(i + 1, { siteId: 'site-of-somebody-else' }));
    await open();
    expect(screen.getByTestId('remote-access-tunnels-cut-site-1')).toHaveTextContent('This site may have more.');
    expect(screen.queryByText('(No active tunnels)')).toBeNull();
  });

  it('has pages for many sites, and a search starts at the first one', async () => {
    await open([{ id: 'site-1', name: 'HQ' }, ...Array.from({ length: 59 }, (_, i) => ({ id: `s-${i}`, name: `Branch ${i}` }))]);
    fireEvent.click(screen.getByTestId('remote-access-sites-pager-next'));
    expect(screen.getAllByRole('button', { name: /^Branch/ })).toHaveLength(10);
    fireEvent.change(screen.getByTestId('remote-access-site-search'), { target: { value: 'hq' } });
    expect(screen.getByRole('button', { name: /^HQ/ })).toBeInTheDocument();
  });
});

describe('OrgRemoteAccessSettings for a person who may only look', () => {
  it('offers no change of a rule and no close of a tunnel', async () => {
    signIn('organizations:read', 'sites:read', 'devices:read');
    await open();
    expect(screen.getByRole('button', { name: 'Add Rule' })).toBeDisabled();
    for (const name of ['Edit', 'Disable', 'Delete', 'Close tunnel']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.getByText('You can view these settings but not change them.')).toBeInTheDocument();
  });

  it('closes a tunnel only with the right to remote access as well', async () => {
    signIn('devices:execute');
    await open();
    expect(screen.getByRole('button', { name: 'Add Rule' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close tunnel' })).toBeNull();
  });

  it('opens the site by its name, for a person who may open it', async () => {
    await open();
    const link = screen.getByRole('link', { name: 'Open site HQ' });
    expect(link).toHaveAttribute('href', '/sites/site-1');
    signIn('organizations:read');
    expect(await screen.findByRole('button', { name: /^HQ/ })).toBeInTheDocument();
    expect(within(document.body).queryByRole('link', { name: 'Open site HQ' })).toBeNull();
  });
});
