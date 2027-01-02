import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useAddDeviceTarget } from './useAddDeviceTarget';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);
let sites: PromiseWithResolvers<Response>;
beforeEach(() => {
  sites = Promise.withResolvers();
  fetchMock.mockReset().mockImplementation(() => sites.promise);
  useOrgStore.setState({ currentOrgId: 'org-1', sites: [], isLoading: false, error: null, organizationsLoaded: true });
});
const list = (names: string[]) => Response.json({ data: names.map((name) => ({ id: name, orgId: 'org-1', name })) });
const state = ({ loading, failed }: ReturnType<typeof useAddDeviceTarget>) => ({ loading, failed });
const open = () => renderHook(() => useAddDeviceTarget(true)).result;

it('is loading until its own sites are read, whatever else the store has read meanwhile', async () => {
  const target = open();
  act(() => { useOrgStore.setState({ isLoading: false }); });
  expect(state(target.current)).toEqual({ loading: true, failed: false });
  await act(async () => { sites.resolve(list(['HQ'])); });
  await waitFor(() => expect(state(target.current)).toEqual({ loading: false, failed: false }));
  expect(target.current.sites.map((site) => site.name)).toEqual(['HQ']);
});

it('an organization without sites is not called failed, or loading, for another read of the store', async () => {
  const target = open();
  await act(async () => { sites.resolve(list([])); });
  await waitFor(() => expect(state(target.current)).toEqual({ loading: false, failed: false }));
  act(() => { useOrgStore.setState({ error: 'The organizations could not be read' }); });
  expect(state(target.current)).toEqual({ loading: false, failed: false });
  act(() => { useOrgStore.setState({ error: null, isLoading: true }); });
  expect(state(target.current)).toEqual({ loading: false, failed: false });
});

it('a failed read of the sites stays failed when another read clears the error of the store, and Retry reads again', async () => {
  const target = open();
  await act(async () => { sites.resolve(Response.json({ error: 'no' }, { status: 500 })); });
  await waitFor(() => expect(target.current.failed).toBe(true));
  act(() => { useOrgStore.setState({ error: null }); });
  expect(state(target.current)).toEqual({ loading: false, failed: true });
  sites = Promise.withResolvers();
  act(() => { target.current.retry!(); });
  expect(state(target.current)).toEqual({ loading: true, failed: false });
  await act(async () => { sites.resolve(list(['HQ'])); });
  await waitFor(() => expect(state(target.current)).toEqual({ loading: false, failed: false }));
});
