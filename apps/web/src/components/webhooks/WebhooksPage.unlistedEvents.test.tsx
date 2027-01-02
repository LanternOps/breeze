import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '../../lib/i18n';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const fetchWithAuth = vi.fn();
const GRANTED = vi.hoisted(() => new Set(['webhooks:read', 'organizations:write']));
// The history draws each delivery also as a card for a phone: webhookDeliveries.shared.test.tsx.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => GRANTED.has(`${r}:${a}`) }),
}));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));

import WebhooksPage from './WebhooksPage';
import { chooseInRow } from './rowMenu.testutil';

// #9693. Events the form has no checkbox for ("*", API-added events) used to be
// dropped on any save from the edit form.
function json(body: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
}

function webhook(events: string[]) {
  return {
    id: 'wh-1', orgId: 'org-1', name: 'Relay', url: 'https://hooks.example.com/a',
    events, headers: [], status: 'active', hasSecret: true,
  };
}

async function openEdit(events: string[], payloadVersion?: 1 | 2) {
  const row = { ...webhook(events), ...(payloadVersion ? { payloadVersion } : {}) };
  fetchWithAuth.mockImplementation((rawUrl: unknown, init?: RequestInit) => {
    const url = String(rawUrl);
    if (init?.method === 'PATCH') return json(row);
    if (url.startsWith('/webhooks/wh-1/deliveries')) return json({ data: [], pagination: { total: 0 } });
    if (url.startsWith('/webhooks')) return json({ data: [row] });
    return json({}, 404);
  });
  render(<WebhooksPage />);
  await screen.findByTestId('webhooks-table-row-wh-1');
  await chooseInRow('edit');
  await screen.findByRole('button', { name: 'Save Changes' });
}

const patched = () =>
  fetchWithAuth.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH');

async function save() {
  fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
  await waitFor(() => expect(patched()).toBe(true));
  const [, init] = fetchWithAuth.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH')!;
  return JSON.parse((init as RequestInit).body as string) as { events: string[]; payloadVersion: number };
}

describe('WebhooksPage edit — events without a checkbox (#9693)', () => {
  beforeEach(() => fetchWithAuth.mockReset());

  it('edits a legacy webhook as v1 and includes the chosen version in PATCH', async () => {
    await openEdit(['alert.triggered']);
    expect((screen.getByTestId('webhook-payload-version-1') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByTestId('webhook-payload-version-2'));
    expect((await save()).payloadVersion).toBe(2);
  });

  it('keeps stored v2 when only the URL changes', async () => {
    await openEdit(['alert.triggered'], 2);
    expect((screen.getByTestId('webhook-payload-version-2') as HTMLInputElement).checked).toBe(true);
    fireEvent.change(document.getElementById('webhook-url')!, { target: { value: 'https://hooks.example.com/b' } });
    expect((await save()).payloadVersion).toBe(2);
  });

  // #10565: alert.escalated is published now, so a stored subscription is an
  // ordinary checked event — not a "Never delivered" chip removed on save.
  it('shows a stored alert.escalated subscription as a checked event and keeps it on save', async () => {
    await openEdit(['alert.escalated', 'alert.triggered']);
    expect(screen.queryByTestId('webhook-never-delivered-chip')).toBeNull();
    expect(screen.queryByTestId('webhook-never-delivered-banner')).toBeNull();
    const box = document.querySelector('input[type="checkbox"][value="alert.escalated"]') as HTMLInputElement | null;
    expect(box?.checked).toBe(true);
    expect((await save()).events.sort()).toEqual(['alert.escalated', 'alert.triggered']);
  });

  it('keeps "*" in the PATCH when only the URL changes, and shows it as a chip', async () => {
    await openEdit(['*']);
    expect(within(screen.getByRole('dialog')).getByText('All events (*)')).toBeTruthy();
    fireEvent.change(document.getElementById('webhook-url')!, { target: { value: 'https://hooks.example.com/b' } });
    const body = await save();
    expect(body.events).toEqual(['*']);
  });

  it('disables the checkbox list while "*" is present', async () => {
    await openEdit(['*']);
    const boxes = Array.from(document.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
    expect(boxes.length).toBeGreaterThan(0);
    expect(boxes.every((b) => b.closest('fieldset')?.disabled)).toBe(true);
  });

  it('keeps an unlisted event alongside checked ones', async () => {
    await openEdit(['device.online', 'custom.thing']);
    expect(document.querySelector('form')!.textContent).toContain('custom.thing');
    const body = await save();
    expect([...body.events].sort()).toEqual(['custom.thing', 'device.online']);
  });

  it('drops an unlisted event once its chip is removed', async () => {
    await openEdit(['device.online', 'custom.thing']);
    fireEvent.click(screen.getByRole('button', { name: 'Remove custom.thing' }));
    const body = await save();
    expect(body.events).toEqual(['device.online']);
  });

  it('keeps a deliberately unchecked catalog event out while an unlisted chip stays', async () => {
    await openEdit(['device.online', 'custom.thing']);
    fireEvent.click(document.querySelector('input[type="checkbox"][value="device.online"]')!);
    const body = await save();
    expect(body.events).toEqual(['custom.thing']);
  });

  it('keeps "*" plus listed events, and re-enables the list when the "*" chip is removed', async () => {
    await openEdit(['*', 'device.online']);
    const fieldset = () => document.querySelector('input[type="checkbox"]')!.closest('fieldset')!;
    expect(fieldset().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Remove All events (*)' }));
    expect(fieldset().disabled).toBe(false);
    const body = await save();
    expect(body.events).toEqual(['device.online']);
  });

  it('create mode: requires an event, then sends only the checked ones', async () => {
    fetchWithAuth.mockImplementation((rawUrl: unknown, init?: RequestInit) => {
      const url = String(rawUrl);
      if (init?.method === 'POST') return json(webhook(['device.online']), 201);
      if (url.startsWith('/webhooks')) return json({ data: [] });
      return json({}, 404);
    });
    render(<WebhooksPage />);
    fireEvent.click((await screen.findAllByRole('button', { name: /New Webhook/ }))[0]!);
    const form = (await screen.findByRole('button', { name: 'Create Webhook' })).closest('form')!;
    expect(form.querySelector('fieldset')!.disabled).toBe(false);
    expect((screen.getByTestId('webhook-payload-version-2') as HTMLInputElement).checked).toBe(true);
    expect(form.querySelector('input[value="alert.acknowledged"]')).toBeTruthy();
    expect(form.querySelector('input[value="alert.suppressed"]')).toBeTruthy();
    expect(form.querySelector('input[value="alert.escalated"]')).toBeTruthy();
    fireEvent.change(document.getElementById('webhook-name')!, { target: { value: 'N' } });
    fireEvent.change(document.getElementById('webhook-url')!, { target: { value: 'https://hooks.example.com/n' } });
    fireEvent.change(document.getElementById('webhook-secret')!, { target: { value: 'sekret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Webhook' }));
    await waitFor(() => expect(document.body.textContent).toMatch(/at least one event/i));
    const posted = () => fetchWithAuth.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'POST');
    expect(posted()).toBe(false);
    fireEvent.click(form.querySelector('input[type="checkbox"][value="device.online"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'Create Webhook' }));
    await waitFor(() => expect(posted()).toBe(true));
    const [, init] = fetchWithAuth.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'POST')!;
    expect(JSON.parse((init as RequestInit).body as string)).toMatchObject({ events: ['device.online'], payloadVersion: 2 });
  });

  it('still requires at least one event after the last chip is removed', async () => {
    await openEdit(['custom.thing']);
    fireEvent.click(screen.getByRole('button', { name: 'Remove custom.thing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(document.body.textContent).toMatch(/at least one event/i));
    expect(patched()).toBe(false);
  });
});
