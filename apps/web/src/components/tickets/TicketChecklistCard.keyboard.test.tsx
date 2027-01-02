// Working through a checklist with the keyboard (#14905): each action leaves
// the focus where it was, or on the next useful place.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel({ tokens: null }), { getState: () => ({ tokens: null }) }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
import TicketChecklistCard from './TicketChecklistCard';

interface Step { id: string; label: string; detail: string | null; done: boolean; source: string; operatorTaskId: null }
const step = (id: string, label: string): Step => ({ id, label, detail: null, done: false, source: 'manual', operatorTaskId: null });
const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => (status < 400 ? { data } : { error: 'refused' }) }) as Response;

let steps: Step[];
let templates: unknown[];
/** When set, each write waits for it. */
let hold: Promise<void> | null;
let refuse: boolean;
const writes = () => fetchWithAuth.mock.calls.filter(([, init]) => (init?.method ?? 'GET') !== 'GET').map(([url, init]) => `${init.method} ${url}`);
const summary = () => ({ items: [...steps], done: steps.filter((s) => s.done).length, total: steps.length });
function holdWrites() {
  let go!: () => void;
  hold = new Promise((resolve) => { go = resolve; });
  return () => act(async () => { hold = null; go(); });
}

beforeEach(() => {
  steps = [step('a', 'Check the log'), step('b', 'Call back'), step('c', 'Write it up')];
  templates = [];
  hold = null;
  refuse = false;
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET') return json(url.startsWith('/ticket-checklist-templates') ? templates : summary());
    await hold;
    if (refuse) return json(null, 500);
    const body = init?.body ? JSON.parse(String(init.body)) as Partial<Step> & { itemIds?: string[] } : {};
    const id = url.split('/').pop()!;
    if (method === 'DELETE') { steps = steps.filter((s) => s.id !== id); return json({ deleted: true }); }
    if (method === 'PATCH') { steps = steps.map((s) => (s.id === id ? { ...s, ...body } : s)); return json(steps.find((s) => s.id === id)); }
    if (body.itemIds) { steps = body.itemIds.map((i) => steps.find((s) => s.id === i)!); return json(summary()); }
    if (url.endsWith('/apply-template')) { steps = [...steps, step('t', 'From the template')]; return json(summary()); }
    if (url.endsWith('/checklist')) { const made = step('n', body.label!); steps = [...steps, made]; return json(made, 201); }
    return json({ template: { id: 't', name: 'x', isActive: true }, skipped: { operator: 0, duplicates: 0 } }, 201);
  });
});

async function show() {
  const view = render(<TicketChecklistCard ticketId="tk-1" />);
  await screen.findByTestId('ticket-checklist-card');
  return view;
}
const button = (name: string) => screen.getByRole('button', { name });
const order = () => screen.getAllByRole('listitem').map((li) => within(li).getByRole('checkbox').getAttribute('aria-label'));

describe('the checklist with the keyboard', () => {
  it('a tick keeps the focus on its box; Space while it saves does nothing, after it takes the tick back', async () => {
    const user = userEvent.setup();
    await show();
    const box = await screen.findByRole('checkbox', { name: 'Check the log' });
    box.focus();
    const release = holdWrites();
    await user.keyboard(' ');
    expect(box).toHaveFocus();
    expect(box).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard(' ');
    expect(writes()).toHaveLength(1);
    await release();
    await waitFor(() => expect(box).toBeChecked());
    expect(box).toHaveFocus();
    await user.keyboard(' ');
    await waitFor(() => expect(box).not.toBeChecked());
    expect(writes()).toHaveLength(2);
  });

  it('a refused tick leaves the box unticked and focused', async () => {
    const user = userEvent.setup();
    await show();
    const box = await screen.findByRole('checkbox', { name: 'Call back' });
    box.focus();
    refuse = true;
    await user.keyboard(' ');
    await waitFor(() => expect(box).toHaveAttribute('aria-disabled', 'false'));
    expect(box).not.toBeChecked();
    expect(box).toHaveFocus();
  });

  it('each button says what it does and to which step', async () => {
    await show();
    await screen.findByRole('checkbox', { name: 'Call back' });
    for (const action of ['Move up', 'Move down', 'Edit', 'Delete']) expect(button(`${action}: Call back`)).toBeInTheDocument();
  });

  it('a step is moved to the end and back with the focus on its button', async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByRole('checkbox', { name: 'Call back' });
    button('Move down: Check the log').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(button('Move down: Check the log')).toHaveAttribute('aria-disabled', 'false'));
    expect(button('Move down: Check the log')).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(writes()).toHaveLength(2));
    await waitFor(() => expect(button('Move up: Check the log')).toHaveAttribute('aria-disabled', 'false'));
    expect(order()).toEqual(['Call back', 'Write it up', 'Check the log']);
    expect(button('Move down: Check the log')).toHaveFocus();
    expect(button('Move down: Check the log')).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(writes()).toHaveLength(2);
  });

  it('Edit opens on the text of the step; Cancel and Save go back to Edit', async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByRole('checkbox', { name: 'Call back' });
    button('Edit: Call back').focus();
    await user.keyboard('{Enter}');
    const text = screen.getByTestId('ticket-checklist-edit-label-b');
    expect(text).toHaveFocus();
    expect(text).toHaveAccessibleName('Step label');
    screen.getByTestId('ticket-checklist-edit-cancel-b').focus();
    await user.keyboard('{Enter}');
    expect(button('Edit: Call back')).toHaveFocus();

    await user.keyboard('{Enter}');
    await user.keyboard(' today');
    screen.getByTestId('ticket-checklist-edit-save-b').focus();
    const release = holdWrites();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('ticket-checklist-edit-save-b')).toHaveFocus();
    await release();
    await waitFor(() => expect(button('Edit: Call back today')).toHaveFocus());
  });

  it('an edit that is answered late does not close the next one', async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByRole('checkbox', { name: 'Call back' });
    await user.click(button('Edit: Call back'));
    await user.type(screen.getByTestId('ticket-checklist-edit-label-b'), '!');
    const release = holdWrites();
    await user.click(screen.getByTestId('ticket-checklist-edit-save-b'));
    await user.click(button('Edit: Write it up'));
    await user.keyboard(' soon');
    await release();
    await screen.findByRole('checkbox', { name: 'Call back!' });
    expect(screen.getByTestId('ticket-checklist-edit-label-c')).toHaveValue('Write it up soon');
    expect(screen.getByTestId('ticket-checklist-edit-label-c')).toHaveFocus();
  });

  it.each([
    { removed: 'Call back', next: 'Write it up' },
    { removed: 'Write it up', next: 'Call back' },
  ])('after "$removed" was deleted the focus is in the row that took its place', async ({ removed, next }) => {
    const user = userEvent.setup();
    await show();
    await screen.findByRole('checkbox', { name: removed });
    button(`Delete: ${removed}`).focus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    await user.tab();
    expect(screen.getByTestId('ticket-checklist-delete-confirm')).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: removed })).toBeNull());
    await waitFor(() => expect(screen.getByRole('checkbox', { name: next })).toHaveFocus());
  });

  it('after the last step was deleted the focus stays in the card', async () => {
    const user = userEvent.setup();
    steps = [step('a', 'Only one')];
    await show();
    await screen.findByRole('checkbox', { name: 'Only one' });
    button('Delete: Only one').focus();
    await user.keyboard('{Enter}');
    await screen.findByRole('dialog');
    act(() => screen.getByTestId('ticket-checklist-delete-confirm').focus());
    await user.keyboard('{Enter}');
    await screen.findByTestId('ticket-checklist-empty');
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Checklist' })).toHaveFocus());
  });

  it('after Add the next step can be typed; what was typed while it saved stays', async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByRole('checkbox', { name: 'Call back' });
    const input = screen.getByTestId('ticket-checklist-add-input');
    await user.click(input);
    await user.keyboard('Four');
    await user.tab();
    expect(screen.getByTestId('ticket-checklist-add')).toHaveFocus();
    await user.keyboard('{Enter}');
    await screen.findByRole('checkbox', { name: 'Four' });
    expect(input).toHaveFocus();
    expect(input).toHaveValue('');
    const release = holdWrites();
    await user.keyboard('Five{Enter}');
    await user.clear(input);
    await user.keyboard('Six');
    await release();
    await screen.findByRole('checkbox', { name: 'Five' });
    expect(input).toHaveValue('Six');
  });

  it('the template forms open on their first field and close on the button that opened them', async () => {
    const user = userEvent.setup();
    templates = [{ id: 'tpl', name: 'Onboarding', isActive: true, orgId: 'o', items: [] }];
    await show();
    await screen.findByRole('checkbox', { name: 'Call back' });
    button('Apply template').focus();
    await user.keyboard('{Enter}');
    const select = screen.getByTestId('ticket-checklist-template-select');
    expect(select).toHaveFocus();
    await screen.findByTestId('ticket-checklist-template-option-tpl');
    await user.selectOptions(select, 'tpl');
    screen.getByTestId('ticket-checklist-apply-submit').focus();
    await user.keyboard('{Enter}');
    await screen.findByRole('checkbox', { name: 'From the template' });
    await waitFor(() => expect(button('Apply template')).toHaveFocus());

    button('Save as template').focus();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('ticket-checklist-save-template-name')).toHaveFocus();
    screen.getByTestId('ticket-checklist-save-template-cancel').focus();
    await user.keyboard('{Enter}');
    expect(button('Save as template')).toHaveFocus();
  });
});
