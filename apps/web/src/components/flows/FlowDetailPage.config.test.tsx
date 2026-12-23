/**
 * The flow record while it is not known whether the server has flows: a read of
 * `/config` that failed is a failed load, not a missing flow. On the real store.
 */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const http = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), ...http }));
const api = vi.hoisted(() => ({ getFlow: vi.fn() }));
vi.mock('./api', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), ...api }));

import { useFeaturesStore } from '../../stores/featuresStore';
import FlowDetailPage from './FlowDetailPage';

const answer = (status: number, body: unknown) => async () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  http.fetchWithAuth.mockReset();
  useFeaturesStore.setState((s) => ({ loaded: false, configOk: false, features: { ...s.features, flows: false } }));
  api.getFlow.mockReturnValue(new Promise(() => {}));
});

describe('a failed read of /config', () => {
  it('shows an error, and Retry reads it again and then the flow', async () => {
    http.fetchWithAuth.mockImplementationOnce(answer(503, { error: 'unavailable' }));
    render(<FlowDetailPage flowId="f-1" />);
    const retry = await screen.findByTestId('flow-error-action');
    expect(screen.queryByTestId('flow-not-found')).toBeNull();
    expect(api.getFlow).not.toHaveBeenCalled();

    http.fetchWithAuth.mockImplementation(answer(200, { features: { flows: true } }));
    await userEvent.click(retry);
    await vi.waitFor(() => expect(api.getFlow).toHaveBeenCalledWith('f-1'));
    expect(screen.queryByTestId('flow-error')).toBeNull();
  });

  it('shows that Retry is running, and no other page sees the features go', async () => {
    http.fetchWithAuth.mockImplementationOnce(answer(503, { error: 'unavailable' }));
    render(<FlowDetailPage flowId="f-1" />);
    const retry = await screen.findByTestId('flow-error-action');
    let settle!: (res: Response) => void;
    http.fetchWithAuth.mockReturnValue(new Promise<Response>((resolve) => { settle = resolve; }));
    const loaded: boolean[] = [];
    const stop = useFeaturesStore.subscribe((s) => loaded.push(s.loaded));
    await userEvent.click(retry);
    stop();
    expect(screen.getByTestId('flow-loading')).toBeInTheDocument();
    expect(loaded).not.toContain(false);
    settle(await answer(200, { features: { flows: false } })());
    expect(await screen.findByTestId('flow-not-found')).toBeInTheDocument();
  });

  it('a Retry that fails too shows the error again', async () => {
    http.fetchWithAuth.mockImplementation(answer(503, { error: 'unavailable' }));
    render(<FlowDetailPage flowId="f-1" />);
    await userEvent.click(await screen.findByTestId('flow-error-action'));
    await vi.waitFor(() => expect(http.fetchWithAuth.mock.calls.filter(([url]) => url === '/config')).toHaveLength(2));
    expect(await screen.findByTestId('flow-error-action')).toBeInTheDocument();
  });

  it('an answer that says flows are off is still a flow that was not found', async () => {
    http.fetchWithAuth.mockImplementation(answer(200, { features: { flows: false } }));
    render(<FlowDetailPage flowId="f-1" />);
    expect(await screen.findByTestId('flow-not-found')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-error')).toBeNull();
    expect(api.getFlow).not.toHaveBeenCalled();
  });
});
