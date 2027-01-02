import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));

import TicketWorkPanel from './TicketWorkPanel';

const run = (id: string, status: string) => ({
  id,
  status,
  source: 'technician',
  ground: 'technician_attestation',
  deviceId: 'dev-1',
  chain: 0,
  queuedAt: '2026-12-04T10:00:00.000Z',
  finishedAt: null,
});

const json = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

/** Routes list, run polls and the POST separately. */
function route(opts: { list: Response | unknown[]; post?: Response }) {
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return opts.post ?? json(202, { data: { runId: 'R9' } });
    if (/\/ai-work\/runs\//.test(url)) {
      return json(200, { data: { status: 'running', summary: null, computeCents: 0, costCents: 0, artifacts: [] } });
    }
    if (Array.isArray(opts.list)) return json(200, { data: opts.list });
    return opts.list;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('TicketWorkPanel', () => {
  it('shows Diagnose with no runs and posts through runAction', async () => {
    route({ list: [] });
    render(<TicketWorkPanel ticketId="T" canEdit canDiagnose />);
    fireEvent.click(await screen.findByTestId('ticket-work-diagnose'));
    await waitFor(() =>
      expect(fetchWithAuth).toHaveBeenCalledWith('/tickets/T/ai-work', expect.objectContaining({ method: 'POST' })),
    );
  });

  it('reloads the list after a successful press', async () => {
    route({ list: [] });
    render(<TicketWorkPanel ticketId="T" canEdit canDiagnose />);
    fireEvent.click(await screen.findByTestId('ticket-work-diagnose'));
    await waitFor(() => {
      const gets = fetchWithAuth.mock.calls.filter(([u, i]) => u === '/tickets/T/ai-work' && !i?.method);
      expect(gets.length).toBe(2);
    });
  });

  it('disables Try again while a run is active', async () => {
    route({ list: [run('R1', 'running')] });
    render(<TicketWorkPanel ticketId="T" canEdit canDiagnose />);
    expect(await screen.findByTestId('ticket-work-try-again')).toBeDisabled();
  });

  it('re-reads the list while a run is active, so Try again re-enables once it settles', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let list = [run('R1', 'running')];
      fetchWithAuth.mockImplementation(async (url: string) => {
        if (/\/ai-work\/runs\//.test(url)) {
          return json(200, { data: { status: 'running', summary: null, computeCents: 0, costCents: 0, artifacts: [] } });
        }
        return json(200, { data: list });
      });
      render(<TicketWorkPanel ticketId="T" canEdit canDiagnose />);
      expect(await screen.findByTestId('ticket-work-try-again')).toBeDisabled();
      list = [run('R1', 'completed')];
      await vi.advanceTimersByTimeAsync(16_000);
      await waitFor(() => expect(screen.getByTestId('ticket-work-try-again')).toBeEnabled());
    } finally {
      vi.useRealTimers();
    }
  });

  it('a transient failure on refresh keeps the runs shown and keeps refreshing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let mode: 'running' | 'fail' | 'done' = 'running';
      fetchWithAuth.mockImplementation(async (url: string) => {
        if (/\/ai-work\/runs\//.test(url)) {
          return json(200, { data: { status: 'running', summary: null, computeCents: 0, costCents: 0, artifacts: [] } });
        }
        if (mode === 'fail') return json(500, { error: 'boom' });
        return json(200, { data: [run('R1', mode === 'done' ? 'completed' : 'running')] });
      });
      render(<TicketWorkPanel ticketId="T" canEdit canDiagnose />);
      expect(await screen.findByTestId('ticket-work-try-again')).toBeDisabled();
      mode = 'fail';
      await vi.advanceTimersByTimeAsync(16_000);
      expect(screen.getByTestId('ticket-work-run-R1')).toBeInTheDocument();
      mode = 'done';
      await vi.advanceTimersByTimeAsync(16_000);
      await waitFor(() => expect(screen.getByTestId('ticket-work-try-again')).toBeEnabled());
    } finally {
      vi.useRealTimers();
    }
  });

  it('says that the diagnoses could not be read after the first one was started, and starts no second one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let started = false;
    fetchWithAuth.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') { started = true; return json(202, { data: { id: 'R1' } }); }
      return started ? json(500, { error: 'boom' }) : json(200, { data: [] });
    });
    render(<TicketWorkPanel ticketId="T" canEdit canDiagnose />);
    const button = await screen.findByTestId('ticket-work-diagnose');
    fireEvent.click(button);
    expect(await screen.findByRole('button', { name: /^Retry/ })).toBeInTheDocument();
    expect(screen.getByTestId('ticket-work-diagnose')).toBeDisabled();
    fetchWithAuth.mockImplementation(async () => json(200, { data: [run('R1', 'completed')] }));
    fireEvent.click(screen.getByRole('button', { name: /^Retry/ }));
    expect(await screen.findByTestId('ticket-work-try-again')).toBeEnabled();
  });

  it('enables Try again when the newest run is finished', async () => {
    route({ list: [run('R1', 'completed')] });
    render(<TicketWorkPanel ticketId="T" canEdit canDiagnose />);
    expect(await screen.findByTestId('ticket-work-try-again')).toBeEnabled();
  });

  it('disables Try again at 3 runs and says why', async () => {
    route({ list: [run('R3', 'completed'), run('R2', 'failed'), run('R1', 'completed')] });
    render(<TicketWorkPanel ticketId="T" canEdit canDiagnose />);
    expect(await screen.findByTestId('ticket-work-try-again')).toBeDisabled();
    expect(screen.getByTestId('ticket-work-panel')).toHaveTextContent('This ticket has used its 3 diagnosis runs.');
  });

  it('hides the button when the caller cannot diagnose, but still shows runs', async () => {
    route({ list: [run('R1', 'completed')] });
    render(<TicketWorkPanel ticketId="T" canEdit canDiagnose={false} />);
    expect(await screen.findByTestId('ticket-work-run-R1')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-work-try-again')).toBeNull();
    expect(screen.queryByTestId('ticket-work-diagnose')).toBeNull();
  });

  it('hides the button when the ticket is not editable', async () => {
    route({ list: [run('R1', 'completed')] });
    render(<TicketWorkPanel ticketId="T" canEdit={false} canDiagnose />);
    await screen.findByTestId('ticket-work-run-R1');
    expect(screen.queryByTestId('ticket-work-try-again')).toBeNull();
  });

  it('passes the ticket-scoped poll path to AiRunCard', async () => {
    route({ list: [run('R1', 'awaiting_approval')] });
    render(<TicketWorkPanel ticketId="T" canEdit canDiagnose />);
    expect(await screen.findByTestId('ticket-work-run-R1')).toBeInTheDocument();
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/tickets/T/ai-work/runs/R1'));
    expect(fetchWithAuth).not.toHaveBeenCalledWith('/ai/agents/runs/R1');
  });

  it('toasts the reason copy on a refusal, once', async () => {
    route({
      list: [],
      post: json(409, { error: 'refused', code: 'TICKET_WORK_REFUSED', reason: 'device_link_untrusted' }),
    });
    render(<TicketWorkPanel ticketId="T" canEdit canDiagnose />);
    fireEvent.click(await screen.findByTestId('ticket-work-diagnose'));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Confirm the device on this ticket first.', type: 'error' }),
    );
  });

  it('toasts the agent_off copy', async () => {
    route({
      list: [],
      post: json(409, { error: 'refused', code: 'TICKET_WORK_REFUSED', reason: 'agent_off' }),
    });
    render(<TicketWorkPanel ticketId="T" canEdit canDiagnose />);
    fireEvent.click(await screen.findByTestId('ticket-work-diagnose'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'The helpdesk agent is turned off for this organization.' }),
      ),
    );
  });

  it('falls back to the "other" copy for an unknown reason', async () => {
    route({
      list: [],
      post: json(409, { error: 'refused', code: 'TICKET_WORK_REFUSED', reason: 'something_new' }),
    });
    render(<TicketWorkPanel ticketId="T" canEdit canDiagnose />);
    fireEvent.click(await screen.findByTestId('ticket-work-diagnose'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'AI diagnosis could not start.' })),
    );
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('renders nothing on 403', async () => {
    route({ list: json(403, { error: 'Forbidden' }) });
    const { container } = render(<TicketWorkPanel ticketId="T" canEdit canDiagnose />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    await new Promise((r) => { setTimeout(r, 20); });
    expect(container.querySelector('[data-testid="ticket-work-panel"]')).toBeNull();
  });

  it('renders nothing on 404', async () => {
    route({ list: json(404, { error: 'Not found' }) });
    const { container } = render(<TicketWorkPanel ticketId="T" canEdit canDiagnose />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    await new Promise((r) => { setTimeout(r, 20); });
    expect(container.querySelector('[data-testid="ticket-work-panel"]')).toBeNull();
  });
});
