import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within, act } from '@testing-library/react';

const fetchWithAuth = vi.fn();
const authToken = vi.hoisted(() => ({ value: null as string | null }));
const tokenFor = (scope: string) => `h.${btoa(JSON.stringify({ scope }))}.s`;
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: Object.assign(
    (sel: (s: unknown) => unknown) => sel({ tokens: authToken.value ? { accessToken: authToken.value } : null }),
    { getState: () => ({ tokens: authToken.value ? { accessToken: authToken.value } : null }) },
  ),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import TicketChecklistCard from './TicketChecklistCard';
import { showToast } from '../shared/Toast';

type Item = ReturnType<typeof item>;

function item(over: Record<string, unknown> = {}): {
  id: string;
  ticketId: string;
  label: string;
  detail: string | null;
  position: number;
  done: boolean;
  doneAt: string | null;
  doneByUserId: string | null;
  source: string;
  sourceTemplateItemId: string | null;
  operatorTaskId: string | null;
  createdAt: string;
} {
  return {
    id: 'i-1',
    ticketId: 'tk-1',
    label: 'Check the sign-in log',
    detail: null,
    position: 0,
    done: false,
    doneAt: null,
    doneByUserId: null,
    source: 'manual',
    sourceTemplateItemId: null,
    operatorTaskId: null,
    createdAt: '2026-09-01T00:00:00.000Z',
    ...over,
  };
}

const jsonRes = (data: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => ({ data }) }) as Response;

const checklistUrl = () => '/tickets/tk-1/checklist';
const itemUrl = (id: string) => `/tickets/checklist/${id}`;

function template(over: Record<string, unknown> = {}) {
  return {
    id: 'tpl-1',
    orgId: 'o-1',
    partnerId: null,
    ownerScope: 'organization',
    name: 'Device onboarding',
    description: null,
    instructions: null,
    isActive: true,
    items: [],
    createdAt: '2026-09-01T00:00:00.000Z',
    ...over,
  };
}

/** A minimal stateful fake server backed by `items`, mirroring what the real
 *  checklist REST surface does for the shapes this component calls. */
function fakeServer(items: Item[], templates: ReturnType<typeof template>[] = []) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url.startsWith('/ticket-checklist-templates') && method === 'GET') {
      return jsonRes(templates);
    }
    if (url === `${checklistUrl()}/apply-template` && method === 'POST') {
      const body = JSON.parse(init!.body as string) as { templateId: string };
      const applied = item({ id: `applied-${body.templateId}`, label: 'Step from template', source: 'checklist_template' });
      items.push(applied);
      return jsonRes({ items, done: items.filter((i) => i.done).length, total: items.length });
    }
    if (url === checklistUrl() && method === 'GET') {
      return jsonRes({ items, done: items.filter((i) => i.done).length, total: items.length });
    }
    if (url === checklistUrl() && method === 'POST') {
      const body = JSON.parse(init!.body as string) as { label: string; detail?: string };
      const created = item({ id: `new-${items.length + 1}`, label: body.label, detail: body.detail ?? null });
      items.push(created);
      return jsonRes(created, 201);
    }
    if (url === `${checklistUrl()}/reorder` && method === 'POST') {
      const body = JSON.parse(init!.body as string) as { itemIds: string[] };
      const reordered = body.itemIds.map((id) => items.find((i) => i.id === id)!);
      return jsonRes({ items: reordered, done: reordered.filter((i) => i.done).length, total: reordered.length });
    }
    if (url.startsWith('/tickets/checklist/') && method === 'PATCH') {
      const id = url.slice('/tickets/checklist/'.length);
      const body = JSON.parse(init!.body as string) as { label?: string; detail?: string | null; done?: boolean };
      const existing = items.find((i) => i.id === id)!;
      const patched: Item = { ...existing };
      if (body.label !== undefined) patched.label = body.label;
      if (body.detail !== undefined) patched.detail = body.detail;
      if (body.done !== undefined) {
        patched.done = body.done;
        patched.doneAt = body.done ? '2026-09-14T00:00:00.000Z' : null;
        patched.doneByUserId = body.done ? 'u-1' : null;
      }
      return jsonRes(patched);
    }
    if (url.startsWith('/tickets/checklist/') && method === 'DELETE') {
      return jsonRes({ deleted: true });
    }
    return jsonRes({});
  });
}

beforeEach(() => {
  fetchWithAuth.mockReset();
});

describe('TicketChecklistCard', () => {
  it('shows derived progress', async () => {
    fetchWithAuth.mockImplementation(fakeServer([item({ id: 'i-1', done: true }), item({ id: 'i-2', label: 'Second step' })]));
    render(<TicketChecklistCard ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-checklist-progress')).toHaveTextContent('1 / 2');
  });

  it('renders nothing (full mode) when the checklist is empty', async () => {
    fetchWithAuth.mockImplementation(fakeServer([]));
    const { container } = render(<TicketChecklistCard ticketId="tk-1" />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(checklistUrl()));
    await waitFor(() => expect(container.querySelector('[data-testid="ticket-checklist-card"]')).toBeNull());
  });

  it('ticks a step with a PATCH carrying exactly { done: true }', async () => {
    fetchWithAuth.mockImplementation(fakeServer([item({ id: 'i-1', done: false })]));
    render(<TicketChecklistCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-checklist-toggle-i-1'));
    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find(
        (args) => args[0] === itemUrl('i-1') && (args[1] as RequestInit)?.method === 'PATCH',
      );
      expect(call).toBeTruthy();
      const body = JSON.parse((call![1] as RequestInit).body as string);
      expect(body).toEqual({ done: true });
      expect(body).not.toHaveProperty('doneAt');
      expect(body).not.toHaveProperty('doneByUserId');
    });
  });

  it('warns on a DONE step only once the LABEL is changed (a note-only edit keeps the tick)', async () => {
    fetchWithAuth.mockImplementation(
      fakeServer([item({ id: 'i-1', done: true, doneAt: '2026-09-10T00:00:00.000Z', doneByUserId: 'u-1' })]),
    );
    render(<TicketChecklistCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-checklist-edit-i-1'));
    await screen.findByTestId('ticket-checklist-edit-label-i-1');
    // Unchanged label (note-only edit): no warning.
    expect(screen.queryByTestId('ticket-checklist-edit-warning')).toBeNull();
    fireEvent.change(screen.getByTestId('ticket-checklist-edit-detail-i-1'), { target: { value: 'a note' } });
    expect(screen.queryByTestId('ticket-checklist-edit-warning')).toBeNull();
    // Changing the label clears the tick, so the warning appears.
    fireEvent.change(screen.getByTestId('ticket-checklist-edit-label-i-1'), { target: { value: 'Different text' } });
    expect(await screen.findByTestId('ticket-checklist-edit-warning')).toBeTruthy();
  });

  it('does NOT show the edit warning for an unticked step', async () => {
    fetchWithAuth.mockImplementation(fakeServer([item({ id: 'i-1', done: false })]));
    render(<TicketChecklistCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-checklist-edit-i-1'));
    // Give the (non-existent) warning a chance to appear before asserting absence.
    await screen.findByTestId('ticket-checklist-edit-label-i-1');
    expect(screen.queryByTestId('ticket-checklist-edit-warning')).toBeNull();
  });

  it('reorders by POSTing the complete id list', async () => {
    fetchWithAuth.mockImplementation(
      fakeServer([item({ id: 'i-1', position: 0 }), item({ id: 'i-2', label: 'Second', position: 1 })]),
    );
    render(<TicketChecklistCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-checklist-down-i-1'));
    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find(
        (args) => args[0] === `${checklistUrl()}/reorder` && (args[1] as RequestInit)?.method === 'POST',
      );
      expect(call).toBeTruthy();
      const body = JSON.parse((call![1] as RequestInit).body as string);
      expect(body).toEqual({ itemIds: ['i-2', 'i-1'] });
    });
  });

  it('adds a step', async () => {
    fetchWithAuth.mockImplementation(fakeServer([item({ id: 'i-1' })]));
    render(<TicketChecklistCard ticketId="tk-1" />);
    fireEvent.change(await screen.findByTestId('ticket-checklist-add-input'), { target: { value: 'New step' } });
    fireEvent.click(screen.getByTestId('ticket-checklist-add'));
    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find(
        (args) => args[0] === checklistUrl() && (args[1] as RequestInit)?.method === 'POST',
      );
      expect(call).toBeTruthy();
      expect(JSON.parse((call![1] as RequestInit).body as string)).toEqual({ label: 'New step' });
    });
  });

  it('asks before it deletes a step, naming the step; Cancel deletes nothing', async () => {
    fetchWithAuth.mockImplementation(fakeServer([item({ id: 'i-1', label: 'Swap the disk' })]));
    render(<TicketChecklistCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-checklist-delete-i-1'));
    expect(await screen.findByTestId('ticket-checklist-delete-dialog')).toHaveTextContent('Swap the disk');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('ticket-checklist-delete-dialog')).toBeNull());
    expect(fetchWithAuth.mock.calls.some(([, init]) => (init as RequestInit)?.method === 'DELETE')).toBe(false);
  });

  it('a step delete without an answer says that the result is not known and reads the steps again', async () => {
    const server = fakeServer([item({ id: 'i-1' })]);
    let reads = 0;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') throw new TypeError('Failed to fetch');
      if (url === checklistUrl()) reads += 1;
      return server(url, init);
    });
    render(<TicketChecklistCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-checklist-delete-i-1'));
    fireEvent.click(await screen.findByTestId('ticket-checklist-delete-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('not known') })));
    await waitFor(() => expect(reads).toBe(2));
    expect(await screen.findByTestId('ticket-checklist-item-i-1')).toBeInTheDocument();
  });

  it('deletes a step', async () => {
    fetchWithAuth.mockImplementation(fakeServer([item({ id: 'i-1' })]));
    render(<TicketChecklistCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-checklist-delete-i-1'));
    fireEvent.click(await screen.findByTestId('ticket-checklist-delete-confirm'));
    await waitFor(() =>
      expect(fetchWithAuth).toHaveBeenCalledWith(itemUrl('i-1'), expect.objectContaining({ method: 'DELETE' })),
    );
  });

  it('compact mode hides add/reorder/delete but keeps the toggle', async () => {
    fetchWithAuth.mockImplementation(fakeServer([item({ id: 'i-1' })]));
    render(<TicketChecklistCard ticketId="tk-1" mode="compact" />);
    expect(await screen.findByTestId('ticket-checklist-toggle-i-1')).toBeTruthy();
    expect(screen.queryByTestId('ticket-checklist-add')).toBeNull();
    expect(screen.queryByTestId('ticket-checklist-up-i-1')).toBeNull();
    expect(screen.queryByTestId('ticket-checklist-down-i-1')).toBeNull();
    expect(screen.queryByTestId('ticket-checklist-delete-i-1')).toBeNull();
  });

  it('renders an XSS-shaped label as text with no img element', async () => {
    const malicious = '<img src=x onerror=alert(1)>';
    fetchWithAuth.mockImplementation(fakeServer([item({ id: 'i-1', label: malicious })]));
    render(<TicketChecklistCard ticketId="tk-1" />);
    const row = await screen.findByTestId('ticket-checklist-item-i-1');
    expect(row.textContent).toContain(malicious);
    expect(within(row).queryByRole('img')).toBeNull();
    expect(row.querySelector('img')).toBeNull();
  });

  it('fires onCountsChange after the initial load', async () => {
    const onCountsChange = vi.fn();
    fetchWithAuth.mockImplementation(fakeServer([item({ id: 'i-1', done: true }), item({ id: 'i-2' })]));
    render(<TicketChecklistCard ticketId="tk-1" onCountsChange={onCountsChange} />);
    await waitFor(() => expect(onCountsChange).toHaveBeenCalledWith({ done: 1, total: 2, known: true }));
  });

  it('fires onCountsChange after a successful mutation', async () => {
    const onCountsChange = vi.fn();
    fetchWithAuth.mockImplementation(fakeServer([item({ id: 'i-1', done: false })]));
    render(<TicketChecklistCard ticketId="tk-1" onCountsChange={onCountsChange} />);
    await waitFor(() => expect(onCountsChange).toHaveBeenCalledWith({ done: 0, total: 1, known: true }));
    fireEvent.click(await screen.findByTestId('ticket-checklist-toggle-i-1'));
    await waitFor(() => expect(onCountsChange).toHaveBeenCalledWith({ done: 1, total: 1, known: true }));
  });

  it('reports known:false when the checklist FAILS to load, instead of a 0/0 that reads as "no checklist"', async () => {
    // The whole point of `known`: a failed fetch leaves the card at 0/0, which
    // is byte-identical to a ticket that genuinely has no checklist. Reporting
    // that as a real count silently disables TicketWorkbench's resolve/close
    // prompt on a network blip.
    const onCountsChange = vi.fn();
    fetchWithAuth.mockImplementation(async () => jsonRes(null, 500));
    render(<TicketChecklistCard ticketId="tk-1" onCountsChange={onCountsChange} />);
    await waitFor(() => expect(onCountsChange).toHaveBeenCalledWith({ done: 0, total: 0, known: false }));
    expect(onCountsChange).not.toHaveBeenCalledWith({ done: 0, total: 0, known: true });
  });

  it('shows an error with a retry instead of vanishing when the load fails', async () => {
    // `return null` on an empty checklist is deliberate; doing it on a FAILED
    // load would leave the technician no affordance telling them the checklist
    // they cannot see might not be empty.
    fetchWithAuth.mockImplementation(async () => jsonRes(null, 500));
    render(<TicketChecklistCard ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-checklist-error')).toBeInTheDocument();

    fetchWithAuth.mockImplementation(fakeServer([item({ id: 'i-1' })]));
    fireEvent.click(screen.getByTestId('ticket-checklist-retry'));
    expect(await screen.findByTestId('ticket-checklist-item-i-1')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-checklist-error')).toBeNull();
  });

  // ── Apply template (#5808 W02) ──────────────────────────────────────────

  it('offers Apply template on an EMPTY checklist when templates exist', async () => {
    // This is what gives W01's card a reachable entry point: an empty checklist
    // otherwise renders nothing at all.
    fetchWithAuth.mockImplementation(fakeServer([], [template()]));
    render(<TicketChecklistCard ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-checklist-apply-template')).toBeInTheDocument();
  });

  it('offers only "Add checklist" on an empty checklist without templates, and starts one by hand (#14412)', async () => {
    fetchWithAuth.mockImplementation(fakeServer([], []));
    const { container, rerender } = render(<TicketChecklistCard ticketId="tk-1" />);
    const start = await screen.findByTestId('ticket-checklist-start');
    expect(screen.queryByTestId('ticket-checklist-card')).toBeNull();
    expect(container.textContent).toBe('Add checklist');

    fireEvent.click(start);
    expect(screen.getByTestId('ticket-checklist-add-input')).toHaveFocus();
    expect(screen.getByTestId('ticket-checklist-templates-link')).toHaveAttribute('href', '/settings/ticketing#templates');

    fireEvent.change(screen.getByTestId('ticket-checklist-add-input'), { target: { value: 'First step' } });
    fireEvent.click(screen.getByTestId('ticket-checklist-add'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(([u, o]) =>
      String(u) === checklistUrl() && (o as RequestInit | undefined)?.method === 'POST')).toBe(true));

    // Another ticket without a checklist starts quiet again.
    const empty = fakeServer([], []);
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => empty(String(url).replace('tk-2', 'tk-1'), init));
    rerender(<TicketChecklistCard ticketId="tk-2" />);
    expect(await screen.findByTestId('ticket-checklist-start')).toBeInTheDocument();
  });

  it('an empty checklist with a template does not send people to the template settings', async () => {
    fetchWithAuth.mockImplementation(fakeServer([], [template()]));
    render(<TicketChecklistCard ticketId="tk-1" />);
    await screen.findByTestId('ticket-checklist-apply-template');
    expect(screen.queryByTestId('ticket-checklist-templates-link')).toBeNull();
    expect(screen.queryByTestId('ticket-checklist-start')).toBeNull();
  });

  it('filters INACTIVE templates out of the picker', async () => {
    fetchWithAuth.mockImplementation(
      fakeServer([], [template({ id: 'tpl-off', isActive: false })]),
    );
    const { container } = render(<TicketChecklistCard ticketId="tk-1" />);
    await waitFor(() => expect(screen.queryByTestId('ticket-checklist-card')).toBeNull());
    expect(container.textContent).toBe('Add checklist');
  });

  it('marks the templates for all organizations in the picker', async () => {
    fetchWithAuth.mockImplementation(
      fakeServer([], [template({ id: 'tpl-shared', orgId: null, partnerId: 'p-1', ownerScope: 'partner' })]),
    );
    render(<TicketChecklistCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-checklist-apply-template'));
    const option = await screen.findByTestId('ticket-checklist-template-option-tpl-shared');
    expect(option.textContent).toMatch(/All organizations/);
  });

  it('POSTs the chosen template with the chosen mode', async () => {
    fetchWithAuth.mockImplementation(fakeServer([item({ id: 'i-1' })], [template()]));
    render(<TicketChecklistCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-checklist-apply-template'));
    fireEvent.change(await screen.findByTestId('ticket-checklist-template-select'), {
      target: { value: 'tpl-1' },
    });
    fireEvent.click(screen.getByTestId('ticket-checklist-apply-mode-replace'));
    fireEvent.click(screen.getByTestId('ticket-checklist-apply-submit'));

    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find(
        ([u]) => u === '/tickets/tk-1/checklist/apply-template',
      );
      expect(call).toBeDefined();
      expect(JSON.parse(call![1].body)).toEqual({
        templateId: 'tpl-1',
        mode: 'replace_unticked',
      });
    });
  });

  it('defaults the mode to append', async () => {
    fetchWithAuth.mockImplementation(fakeServer([item({ id: 'i-1' })], [template()]));
    render(<TicketChecklistCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-checklist-apply-template'));
    fireEvent.change(await screen.findByTestId('ticket-checklist-template-select'), {
      target: { value: 'tpl-1' },
    });
    fireEvent.click(screen.getByTestId('ticket-checklist-apply-submit'));

    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find(
        ([u]) => u === '/tickets/tk-1/checklist/apply-template',
      );
      expect(call).toBeDefined();
      expect(JSON.parse(call![1].body).mode).toBe('append');
    });
  });

  it('does NOT vanish when the TEMPLATE fetch fails on an empty checklist', async () => {
    // A failed template fetch (401/403/500) must not render identically to
    // "this MSP has no templates" — that would hide the card entirely and give
    // the technician no signal that anything went wrong.
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/ticket-checklist-templates')) return jsonRes(null, 500);
      return jsonRes({ items: [], done: 0, total: 0 });
    });
    render(<TicketChecklistCard ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-checklist-templates-error')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-checklist-apply-template')).toBeNull();
  });

  it('recovers the picker when the template retry succeeds', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/ticket-checklist-templates')) return jsonRes(null, 500);
      return jsonRes({ items: [], done: 0, total: 0 });
    });
    render(<TicketChecklistCard ticketId="tk-1" />);
    await screen.findByTestId('ticket-checklist-templates-error');

    fetchWithAuth.mockImplementation(fakeServer([], [template()]));
    fireEvent.click(screen.getByTestId('ticket-checklist-templates-retry'));
    expect(await screen.findByTestId('ticket-checklist-apply-template')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-checklist-templates-error')).toBeNull();
  });

  it('compact mode does NOT offer Apply template', async () => {
    fetchWithAuth.mockImplementation(fakeServer([item({ id: 'i-1' })], [template()]));
    render(<TicketChecklistCard ticketId="tk-1" mode="compact" />);
    await screen.findByTestId('ticket-checklist-item-i-1');
    expect(screen.queryByTestId('ticket-checklist-apply-template')).toBeNull();
  });
});

describe('operator_task items (recipe spec §6.5)', () => {
  it('renders the Operator badge and a link to the task', async () => {
    const server = fakeServer([
      item({ id: 'it-op', label: 'Collect the laptop', source: 'operator_task', operatorTaskId: 'task-9' }),
    ]);
    fetchWithAuth.mockImplementation(server);
    render(<TicketChecklistCard ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-checklist-operator-badge-it-op')).toBeInTheDocument();
    const link = screen.getByTestId('ticket-checklist-operator-link-it-op');
    // The UI route, not the API path: /operator/tasks/:id (the href
    // DelegateToOperatorButton.tsx:115 already navigates to).
    expect(link).toHaveAttribute('href', '/operator/tasks/task-9');
  });

  it('renders the badge WITHOUT a link when the task is not resolvable', async () => {
    // operatorTaskId is null when the step lives in another org — a ticket that
    // has been moved between orgs. The badge still explains where the step came
    // from; the link would point into another tenant.
    const server = fakeServer([
      item({ id: 'it-moved', source: 'operator_task', operatorTaskId: null }),
    ]);
    fetchWithAuth.mockImplementation(server);
    render(<TicketChecklistCard ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-checklist-operator-badge-it-moved')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-checklist-operator-link-it-moved')).toBeNull();
  });

  it('shows no badge on a manual item', async () => {
    const server = fakeServer([item({ id: 'it-man', source: 'manual' })]);
    fetchWithAuth.mockImplementation(server);
    render(<TicketChecklistCard ticketId="tk-1" />);
    await screen.findByTestId('ticket-checklist-item-it-man');
    expect(screen.queryByTestId('ticket-checklist-operator-badge-it-man')).toBeNull();
  });

  it('still lets a human tick an operator_task item — the Operator waits on exactly this', async () => {
    // Guarding against an over-eager "it belongs to a robot, make it read-only".
    // The tick is the ONLY way a human_work step ever completes.
    const server = fakeServer([item({ id: 'it-op', source: 'operator_task', operatorTaskId: 'task-9' })]);
    fetchWithAuth.mockImplementation(server);
    render(<TicketChecklistCard ticketId="tk-1" />);
    const toggle = await screen.findByTestId('ticket-checklist-toggle-it-op');
    expect(toggle).not.toBeDisabled();
  });

  it('surfaces the 409 refusal when deleting an item a task is waiting on', async () => {
    // runClientAction + the FRIENDLY code map. A silent no-op here would look
    // to the technician exactly like a successful delete.
    const items = [item({ id: 'it-op', source: 'operator_task', operatorTaskId: 'task-9' })];
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url === checklistUrl() && method === 'GET') {
        return jsonRes({ items, done: 0, total: items.length });
      }
      if (url.startsWith('/tickets/checklist/') && method === 'DELETE') {
        return {
          ok: false,
          status: 409,
          json: async () => ({ error: 'An Operator task is waiting on this step.', code: 'CHECKLIST_OPERATOR_STEP_WAITING' }),
        } as Response;
      }
      return jsonRes({});
    });
    render(<TicketChecklistCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-checklist-delete-it-op'));
    fireEvent.click(await screen.findByTestId('ticket-checklist-delete-confirm'));
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'An AI task is still waiting on this step, so it can\'t be deleted. Tick it when the work is done, or stop the task first.' }),
      );
    });
    // The item must still be present — the delete was refused, not silently dropped.
    expect(screen.getByTestId('ticket-checklist-item-it-op')).toBeInTheDocument();
  });

  it('surfaces the 409 refusal when replacing unticked steps an Operator task is waiting on', async () => {
    // #6931: apply with replace_unticked returns the same code as delete, with
    // apply-specific wording, and the checklist is left as it was.
    const items = [item({ id: 'it-op', source: 'operator_task', operatorTaskId: 'task-9' })];
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url.startsWith('/ticket-checklist-templates') && method === 'GET') {
        return jsonRes([template()]);
      }
      if (url === checklistUrl() && method === 'GET') {
        return jsonRes({ items, done: 0, total: items.length });
      }
      if (url === `${checklistUrl()}/apply-template` && method === 'POST') {
        return {
          ok: false,
          status: 409,
          json: async () => ({ error: 'server prose', code: 'CHECKLIST_OPERATOR_STEP_WAITING' }),
        } as Response;
      }
      return jsonRes({});
    });
    render(<TicketChecklistCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-checklist-apply-template'));
    fireEvent.change(await screen.findByTestId('ticket-checklist-template-select'), {
      target: { value: 'tpl-1' },
    });
    fireEvent.click(screen.getByTestId('ticket-checklist-apply-mode-replace'));
    fireEvent.click(screen.getByTestId('ticket-checklist-apply-submit'));
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'An AI task is waiting on one of this ticket\'s unticked steps, so the template can\'t replace them. Choose \u201cAdd these steps to the existing checklist\u201d instead, tick the step when the work is done, or stop the task first.',
        }),
      );
    });
    expect(screen.getByTestId('ticket-checklist-item-it-op')).toBeInTheDocument();
  });

  describe('save as template (#9180)', () => {
    const saveUrl = () => `${checklistUrl()}/save-as-template`;

    function serverWithSave(items: Item[], saveRes: () => Response) {
      const base = fakeServer(items);
      return vi.fn(async (url: string, init?: RequestInit) =>
        url === saveUrl() && init?.method === 'POST' ? saveRes() : base(url, init));
    }

    it('is offered only when the ticket has steps', async () => {
      fetchWithAuth.mockImplementation(fakeServer([item()]));
      render(<TicketChecklistCard ticketId="tk-1" />);
      expect(await screen.findByTestId('ticket-checklist-save-template')).toBeTruthy();
    });

    it('is not offered in compact mode', async () => {
      fetchWithAuth.mockImplementation(fakeServer([item()]));
      render(<TicketChecklistCard ticketId="tk-1" mode="compact" />);
      await screen.findByTestId('ticket-checklist-progress');
      expect(screen.queryByTestId('ticket-checklist-save-template')).toBeNull();
    });

    it('POSTs the name as an org-owned template and reports what was left out', async () => {
      const saved = template({ id: 'tpl-new', name: 'Runbook' });
      fetchWithAuth.mockImplementation(
        serverWithSave([item()], () => jsonRes({ template: saved, skipped: { operator: 1, duplicates: 2 } }, 201)),
      );
      render(<TicketChecklistCard ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-checklist-save-template'));
      expect(screen.getByTestId('ticket-checklist-save-template-submit')).toHaveAttribute('aria-disabled', 'true');
      fireEvent.change(screen.getByTestId('ticket-checklist-save-template-name'), { target: { value: '  Runbook ' } });
      fireEvent.click(screen.getByTestId('ticket-checklist-save-template-submit'));

      await waitFor(() => {
        const call = fetchWithAuth.mock.calls.find((c) => c[0] === saveUrl());
        expect(call).toBeTruthy();
        expect(JSON.parse((call![1] as RequestInit).body as string)).toEqual({ name: 'Runbook', ownerScope: 'organization' });
      });
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: expect.stringContaining('Runbook') }),
      ));
      const toast = vi.mocked(showToast).mock.calls.at(-1)![0] as { message: string };
      expect(toast.message).toContain('1 AI task');
      expect(toast.message).toContain('2 repeated');
      await waitFor(() => expect(screen.queryByTestId('ticket-checklist-save-template-form')).toBeNull());
    });

    it('shows the all-organizations option only when the host allows it, and sends partner scope', async () => {
      fetchWithAuth.mockImplementation(
        serverWithSave([item()], () => jsonRes({ template: template(), skipped: { operator: 0, duplicates: 0 } }, 201)),
      );
      const { unmount } = render(<TicketChecklistCard ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-checklist-save-template'));
      expect(screen.queryByTestId('ticket-checklist-save-template-partner')).toBeNull();
      unmount();

      render(<TicketChecklistCard ticketId="tk-1" canSavePartnerWide />);
      fireEvent.click(await screen.findByTestId('ticket-checklist-save-template'));
      fireEvent.click(screen.getByTestId('ticket-checklist-save-template-partner'));
      fireEvent.change(screen.getByTestId('ticket-checklist-save-template-name'), { target: { value: 'Shared' } });
      fireEvent.click(screen.getByTestId('ticket-checklist-save-template-submit'));
      await waitFor(() => {
        const call = fetchWithAuth.mock.calls.filter((c) => c[0] === saveUrl()).at(-1);
        expect(JSON.parse((call![1] as RequestInit).body as string)).toEqual({ name: 'Shared', ownerScope: 'partner' });
      });
    });

    it('surfaces a failure (toast) and keeps the form open', async () => {
      fetchWithAuth.mockImplementation(
        serverWithSave([item()], () => ({ ok: false, status: 409, json: async () => ({ error: 'exists', code: 'DUPLICATE_CHECKLIST_TEMPLATE_NAME' }) }) as Response),
      );
      render(<TicketChecklistCard ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-checklist-save-template'));
      fireEvent.change(screen.getByTestId('ticket-checklist-save-template-name'), { target: { value: 'Dup' } });
      fireEvent.click(screen.getByTestId('ticket-checklist-save-template-submit'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
      expect(screen.getByTestId('ticket-checklist-save-template-form')).toBeTruthy();
    });
  });

  describe('readOnly (merged tombstone ticket, #10025)', () => {
    it('keeps the steps readable but offers no write control', async () => {
      fetchWithAuth.mockImplementation(fakeServer(
        [item({ id: 'i-1', done: true }), item({ id: 'i-2', label: 'Second step' })],
        [template()],
      ));
      render(<TicketChecklistCard ticketId="tk-1" readOnly />);
      expect(await screen.findByTestId('ticket-checklist-progress')).toHaveTextContent('1 / 2');
      expect(screen.getByTestId('ticket-checklist-item-i-2')).toHaveTextContent('Second step');
      expect(screen.getByTestId('ticket-checklist-toggle-i-1')).toBeDisabled();
      expect(screen.getByTestId('ticket-checklist-toggle-i-2')).toBeDisabled();
      for (const id of [
        'ticket-checklist-edit-i-1', 'ticket-checklist-delete-i-1', 'ticket-checklist-up-i-1',
        'ticket-checklist-down-i-1', 'ticket-checklist-add-form', 'ticket-checklist-apply-template',
        'ticket-checklist-save-template',
      ]) {
        expect(screen.queryByTestId(id), id).toBeNull();
      }
      const writes = fetchWithAuth.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');
      expect(writes).toEqual([]);
    });

    it('renders nothing for an empty checklist and never fetches templates', async () => {
      fetchWithAuth.mockImplementation(fakeServer([], [template()]));
      const { container } = render(<TicketChecklistCard ticketId="tk-1" readOnly />);
      await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(checklistUrl()));
      await act(async () => { await Promise.resolve(); });
      expect(container.textContent).toBe('');
      expect(fetchWithAuth.mock.calls.some(([u]) => String(u).startsWith('/ticket-checklist-templates'))).toBe(false);
    });

    it('still surfaces a failed load with a retry (GET only)', async () => {
      fetchWithAuth.mockImplementation(async () => ({ ok: false, status: 500, json: async () => ({}) }) as Response);
      render(<TicketChecklistCard ticketId="tk-1" readOnly />);
      expect(await screen.findByTestId('ticket-checklist-error')).toBeTruthy();
      expect(screen.getByTestId('ticket-checklist-retry')).toBeTruthy();
    });
  });
});

describe('TicketChecklistCard scope gating (#13578)', () => {
  afterEach(() => { authToken.value = null; });

  it('organization scope: requests nothing and renders nothing', async () => {
    authToken.value = tokenFor('organization');
    fetchWithAuth.mockImplementation(fakeServer([item()], [template()]));
    const { container } = render(<TicketChecklistCard ticketId="tk-1" />);
    await act(async () => { await Promise.resolve(); });
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="ticket-checklist-card"]')).toBeNull();
  });

  it('partner scope: still loads the checklist', async () => {
    authToken.value = tokenFor('partner');
    fetchWithAuth.mockImplementation(fakeServer([item()]));
    render(<TicketChecklistCard ticketId="tk-1" />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(checklistUrl()));
    expect(await screen.findByTestId('ticket-checklist-card')).toBeInTheDocument();
  });
});
