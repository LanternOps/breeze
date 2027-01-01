import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useAuthStore } from '../stores/auth';
import { runLogoutHooks } from '../stores/logoutHooks';
import { useOrgStore } from '../stores/orgStore';
import { listAddress, useListAddress, useRememberedList } from './listAddress';
import { replaceUrl } from './replaceUrl';

const signIn = (id: string) => useAuthStore.setState({ user: { id } as never });
function List({ orgId }: { orgId: string | null }) {
  useRememberedList('scripts', (hash) => hash, orgId);
  return null;
}
function Back() {
  return <a href={useListAddress('scripts')}>Back</a>;
}

beforeEach(() => {
  window.sessionStorage.clear();
  signIn('u1');
  useOrgStore.setState({ currentOrgId: 'o1' });
  window.history.replaceState(null, '', '/scripts');
});

describe('the way back to a list', () => {
  it('leads to the list as it was: filter, order and page, also when they were changed in place', () => {
    const { unmount } = render(<List orgId="o1" />);
    act(() => replaceUrl('/scripts#q=disk&sort=name.desc&page=3'));
    unmount();
    window.history.replaceState(null, '', '/scripts/s1');
    render(<Back />);
    expect(screen.getByRole('link')).toHaveAttribute('href', '/scripts#q=disk&sort=name.desc&page=3');
  });

  it('is the plain list once its filter was cleared', () => {
    render(<List orgId="o1" />);
    act(() => replaceUrl('/scripts#q=disk'));
    act(() => replaceUrl('/scripts'));
    expect(listAddress('scripts')).toBe('/scripts');
  });

  it('does not take the address of the next page for one of the list', () => {
    render(<List orgId="o1" />);
    act(() => replaceUrl('/scripts#q=disk'));
    act(() => replaceUrl('/scripts/s1#other'));
    expect(listAddress('scripts')).toBe('/scripts#q=disk');
  });

  it('is the plain list for another organization, another person and after a sign-out', () => {
    render(<List orgId="o1" />);
    act(() => replaceUrl('/scripts#q=disk'));
    act(() => useOrgStore.setState({ currentOrgId: 'o2' }));
    expect(listAddress('scripts')).toBe('/scripts');
    act(() => useOrgStore.setState({ currentOrgId: 'o1' }));
    expect(listAddress('scripts')).toBe('/scripts#q=disk');
    runLogoutHooks();
    expect(window.sessionStorage).toHaveLength(0);
    act(() => replaceUrl('/scripts#q=disk'));
    window.history.replaceState(null, '', '/scripts/s1');
    act(() => signIn('u2'));
    expect(listAddress('scripts')).toBe('/scripts');
  });

  it('keeps the lists apart', () => {
    render(<List orgId="o1" />);
    act(() => replaceUrl('/scripts#q=disk'));
    expect(listAddress('jobs')).toBe('/jobs');
  });
});
