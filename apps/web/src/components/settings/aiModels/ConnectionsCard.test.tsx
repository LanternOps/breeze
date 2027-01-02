import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SNAPSHOT, GATEWAY_CONNECTION, CONN, GW, jsonRes } from './testFixtures';
import { offeringRow, snapWith } from './offeringFixtures';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { fetchWithAuth } from '../../../stores/auth';
import { confirmLeave } from '@/lib/unsavedWork';
import ConnectionsCard from './ConnectionsCard';

describe('ConnectionsCard', () => {
  it('keeps the Anthropic option enabled with an existing Anthropic connection (W08b: several allowed, #7606)', () => {
    render(<ConnectionsCard snapshot={SNAPSHOT} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ai-connection-add'));
    expect((screen.getByTestId('ai-connection-add-kind-anthropic') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('ai-connection-add-kind-openai') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId('ai-connection-add-kind-anthropic'));
    expect(screen.getByTestId('ai-connection-key')).toBeTruthy();
  });

  it('choosing OpenAI-compatible opens the drawer with that kind form', () => {
    render(<ConnectionsCard snapshot={SNAPSHOT} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ai-connection-add'));
    fireEvent.click(screen.getByTestId('ai-connection-add-kind-openai'));
    expect(screen.getByTestId('ai-connection-openai-form')).toBeTruthy();
  });

  it('choosing Anthropic (none connected) opens the key form', () => {
    render(<ConnectionsCard snapshot={{ ...SNAPSHOT, connections: [SNAPSHOT.connections[0]!] }} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ai-connection-add'));
    fireEvent.click(screen.getByTestId('ai-connection-add-kind-anthropic'));
    expect(screen.getByTestId('ai-connection-key')).toBeTruthy();
  });

  it('a gateway row shows the endpoint host and the key tail', () => {
    render(<ConnectionsCard snapshot={{ ...SNAPSHOT, connections: [...SNAPSHOT.connections, GATEWAY_CONNECTION] }} onChanged={vi.fn()} />);
    expect(screen.getByTestId(`ai-connection-row-host-${GW}`).textContent).toBe('llm.example.com');
    expect(screen.getByTestId(`ai-connection-row-${GW}`).textContent).toContain('••••1234');
    expect(screen.queryByTestId(`ai-connection-env-managed-${GW}`)).toBeNull();
  });

  it('a keyless gateway row says "No key"', () => {
    render(<ConnectionsCard snapshot={{ ...SNAPSHOT, connections: [{ ...GATEWAY_CONNECTION, keyLast4: null }] }} onChanged={vi.fn()} />);
    expect(screen.getByTestId(`ai-connection-key-${GW}`).textContent).toMatch(/no key/i);
  });

  it('shows the discovered-model count, or the scrubbed discovery error', () => {
    const found = { ...GATEWAY_CONNECTION, lastDiscoveredAt: new Date(Date.now() - 3 * 60_000).toISOString() };
    const snap = snapWith([offeringRow({ id: 'a', connectionId: GW }), offeringRow({ id: 'b', connectionId: GW })]);
    const { rerender } = render(<ConnectionsCard snapshot={{ ...snap, connections: [found] }} onChanged={vi.fn()} />);
    expect(screen.getByTestId(`ai-connection-discovery-${GW}`).textContent).toMatch(/2 models/);
    rerender(<ConnectionsCard snapshot={{ ...snap, connections: [{ ...found, discoveryError: 'Endpoint unreachable' }] }} onChanged={vi.fn()} />);
    expect(screen.getByTestId(`ai-connection-discovery-${GW}`).textContent).toContain('Endpoint unreachable');
  });

  it('an env-managed row carries the badge and opens a read-only drawer', () => {
    render(<ConnectionsCard snapshot={{ ...SNAPSHOT, connections: [{ ...GATEWAY_CONNECTION, managedBy: 'env' }] }} onChanged={vi.fn()} />);
    expect(screen.getByTestId(`ai-connection-env-managed-${GW}`)).toBeTruthy();
    fireEvent.click(screen.getByTestId(`ai-connection-edit-${GW}`));
    expect((screen.getByTestId('ai-connection-openai-base-url') as HTMLInputElement).disabled).toBe(true);
  });
});

describe('a saved connection, before the list was read again', () => {
  const OTHER = { ...SNAPSHOT.connections[1]!, id: '55555555-5555-4555-8555-555555555555', name: 'Second' };
  const before = { ...SNAPSHOT, connections: [...SNAPSHOT.connections, OTHER] };
  const after = { ...before, connections: before.connections.map((c) => (c.id === CONN ? { ...c, name: 'Prod' } : c)) };
  const drawer = () => screen.queryByTestId('ai-connection-drawer');
  const edit = (id: string) => fireEvent.click(screen.getByTestId(`ai-connection-edit-${id}`));

  const saveAndHoldTheRead = async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonRes({ id: CONN }));
    let finish!: () => void;
    const onChanged = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const view = render(<ConnectionsCard snapshot={before} onChanged={onChanged} />);
    edit(CONN);
    fireEvent.change(screen.getByTestId('ai-connection-name'), { target: { value: 'Prod' } });
    fireEvent.click(screen.getByTestId('ai-connection-save'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    return async () => {
      view.rerender(<ConnectionsCard snapshot={after} onChanged={onChanged} />);
      await act(async () => finish());
    };
  };

  it('the drawer is gone, and a link asks nothing', async () => {
    await saveAndHoldTheRead();
    expect(drawer()).toBeNull();
    const ask = vi.spyOn(window, 'confirm');
    expect(confirmLeave()).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it('opened again, it waits for the read and shows what was saved', async () => {
    const finish = await saveAndHoldTheRead();
    edit(CONN);
    await act(async () => {});
    expect(drawer()).toBeNull();
    await finish();
    expect(screen.getByTestId('ai-connection-name')).toHaveValue('Prod');
    expect(screen.getByTestId('ai-connection-save')).toBeDisabled();
  });

  it('another connection opens at once, and the one that waited does not take its place', async () => {
    const finish = await saveAndHoldTheRead();
    edit(CONN);
    edit(OTHER.id);
    expect(screen.getByTestId('ai-connection-name')).toHaveValue('Second');
    await finish();
    expect(screen.getByTestId('ai-connection-name')).toHaveValue('Second');
  });
});
