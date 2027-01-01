import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn(), useAuthStore: { getState: () => ({}), subscribe: vi.fn() } }));

import { useOrgStore, type Organization } from '../stores/orgStore';
import { useNewRecordOrg } from './useNewRecordOrg';

const A = 'org-a';
const B = 'org-b';
const both = [{ id: A, name: 'Acme' }, { id: B, name: 'Globex' }] as Organization[];
const header = (currentOrgId: string | null, allOrgs = currentOrgId === null) => useOrgStore.setState({ currentOrgId, allOrgs });

beforeEach(() => useOrgStore.setState({ currentOrgId: B, allOrgs: false, organizations: both, organizationsLoaded: true, error: null }));

describe('useNewRecordOrg with a given organization', () => {
  it('opens for the given one, not for the one in the header, and does not count it as chosen', () => {
    const { result } = renderHook(() => useNewRecordOrg(false, A));
    expect(result.current).toMatchObject({ orgId: A, name: 'Acme', openedForOrg: true, chosen: false, elsewhere: true, asks: true, listOrg: A });
  });

  it('stays with it when the header changes, also from a header that is still looking', () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [], organizationsLoaded: false });
    const { result } = renderHook(() => useNewRecordOrg(false, A));
    expect(result.current).toMatchObject({ orgId: A, elsewhere: false, asks: false });
    act(() => useOrgStore.setState({ currentOrgId: B, organizations: both, organizationsLoaded: true }));
    expect(result.current).toMatchObject({ orgId: A, elsewhere: true });
    act(() => header(null));
    expect(result.current).toMatchObject({ orgId: A, elsewhere: true });
    act(() => header(A));
    expect(result.current).toMatchObject({ orgId: A, elsewhere: false, asks: false });
  });

  it('gives way to the one the person chooses', () => {
    const { result } = renderHook(() => useNewRecordOrg(false, A));
    act(() => result.current.choose(B));
    expect(result.current).toMatchObject({ orgId: B, chosen: true });
  });

  it('null: nobody is chosen, so it asks, and takes neither the header nor the only organization there is', () => {
    const { result } = renderHook(() => useNewRecordOrg(false, null));
    expect(result.current).toMatchObject({ orgId: null, asks: true, openedForOrg: false, chosen: false });
    act(() => useOrgStore.setState({ organizations: [both[1]!] }));
    expect(result.current.orgId).toBeNull();
    act(() => header(A));
    expect(result.current.orgId).toBeNull();
  });

  it('a person of one organization has theirs; the given one only stands in while theirs is not known', () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [], organizationsLoaded: false });
    const { result } = renderHook(() => useNewRecordOrg(true, A));
    expect(result.current).toMatchObject({ orgId: A, asks: false });
    act(() => header(B));
    expect(result.current).toMatchObject({ orgId: B, asks: false });
  });
});

describe('useNewRecordOrg without one', () => {
  it('opens for the organization in the header, and stays with it', () => {
    const { result } = renderHook(() => useNewRecordOrg(false));
    expect(result.current).toMatchObject({ orgId: B, openedForOrg: true, asks: false });
    act(() => header(A));
    expect(result.current).toMatchObject({ orgId: B, elsewhere: true });
  });

  it('takes the only organization there is', () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [both[0]!] });
    const { result } = renderHook(() => useNewRecordOrg(false));
    expect(result.current).toMatchObject({ orgId: A, asks: true });
  });
});
