import { useLayoutEffect } from 'react';
import { renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useDockStore } from '../../stores/dockStore';
import { resetTicketSessionStoreForTests, useTicketSessionStore } from '../../stores/ticketSessionStore';
import type { TicketDetail } from './ticketConfig';
import { useTicketOnScreen } from './useTicketOnScreen';

vi.mock('../../stores/auth', async importOriginal => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(async () => new Response(JSON.stringify({ data: { comments: [] } }))),
}));

const state = useTicketSessionStore.getState;
const ticket = {
  id: 'a', orgId: 'org', internalNumber: 'T1', subject: 'Help', deviceId: null,
  assist: { deviceHostname: 'Laptop', ownerDisplayName: 'Sam' },
} as TicketDetail;

afterEach(() => {
  resetTicketSessionStoreForTests();
  useDockStore.setState({ active: null });
});

it('registers in layout before loading and unregisters on unmount', () => {
  const { unmount } = renderHook(() => {
    useTicketOnScreen('a', vi.fn(), null);
    useLayoutEffect(() => { expect(state().pageTicketId).toBe('a'); }, []);
  });
  unmount();
  expect(state().pageTicketId).toBeNull();
  expect(state().carried).toBeNull();
});

it.each([null, 'ai', 'help'] as const)('carries the last live ticket on unmount with %s active', active => {
  useDockStore.setState({ active });
  useTicketSessionStore.setState({ claimed: 'a', live: { ...state().live, ticketId: 'a', phase: 'live' } });
  const { rerender, unmount } = renderHook((data: TicketDetail | null) => useTicketOnScreen('a', vi.fn(), data),
    { initialProps: null as TicketDetail | null });
  rerender(ticket);
  expect(state().carried).toBeNull();
  unmount();
  expect(state().pageTicketId).toBeNull();
  expect(state().carried).toEqual({
    ticketId: 'a', number: 'T1', orgId: 'org', subject: 'Help', deviceId: null,
    deviceHostname: 'Laptop', osAccount: 'Sam',
  });
  expect(useDockStore.getState().active).toBe(active ?? 'ticketReply');
});

it('carries the previous detail when switching directly to another ticket', () => {
  useTicketSessionStore.setState({ claimed: 'a', live: { ...state().live, ticketId: 'a', phase: 'live' } });
  const { rerender } = renderHook((data: TicketDetail) => useTicketOnScreen(data.id, vi.fn(), data),
    { initialProps: ticket });
  rerender({ ...ticket, id: 'b' });
  expect(state().pageTicketId).toBe('b');
  expect(state().carried?.ticketId).toBe('a');
});

it('carries the claimed ticket even after a refused join on another ticket rewrote live', () => {
  useTicketSessionStore.setState({ claimed: 'a', live: { ...state().live, ticketId: 'b', phase: 'held', holderName: 'Sam' } });
  const { unmount } = renderHook(() => useTicketOnScreen('a', vi.fn(), ticket));
  unmount();
  expect(state().carried?.ticketId).toBe('a');
});

it('does not carry a ticket this tab holds no claim on, nor open the dock', () => {
  useTicketSessionStore.setState({ claimed: null, live: { ...state().live, ticketId: 'a', phase: 'held', holderName: 'Sam' } });
  const { unmount } = renderHook(() => useTicketOnScreen('a', vi.fn(), ticket));
  unmount();
  expect(state().carried).toBeNull();
  expect(useDockStore.getState().active).toBeNull();
});

it('keeps Ticket reply as the shown tool when it was already shown', () => {
  useDockStore.setState({ active: 'ticketReply' });
  useTicketSessionStore.setState({ claimed: 'a', live: { ...state().live, ticketId: 'a', phase: 'live' } });
  const { unmount } = renderHook(() => useTicketOnScreen('a', vi.fn(), ticket));
  unmount();
  expect(state().carried?.ticketId).toBe('a');
  expect(useDockStore.getState().active).toBe('ticketReply');
});
