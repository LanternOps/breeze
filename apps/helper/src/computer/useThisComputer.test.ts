// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../stores/chatStore', () => {
  const state = { agentConfig: { api_url: 'https://example.test', agent_id: 'agent-1', helper_version: '0.130.0' } };
  const useChatStore = Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(state) : state), {
    getState: () => state,
    setState: () => {},
  });
  return { useChatStore };
});

import { invoke } from '@tauri-apps/api/core';

import { THIS_COMPUTER_CACHE_KEY, resetThisComputerForTests, useThisComputer, type ThisComputer } from './useThisComputer';

const LOCAL: ThisComputer = {
  name: 'DANA-LT-042',
  account: { username: 'dlopez', realName: 'Dana Lopez' },
  ipAddresses: ['10.0.4.23'],
  osName: 'Windows',
  osVersion: '11 23H2',
  model: null,
  serial: null,
  lastRestart: '2026-12-01T08:14:00Z',
  storage: [{ mount: 'C:\\', totalBytes: 512e9, freeBytes: 120e9 }],
  memoryTotalBytes: 16 * 1024 ** 3,
};

function mockDevice(local: ThisComputer, server: (() => unknown) | 'offline') {
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'get_this_computer') return local;
    if (cmd === 'helper_fetch') {
      expect((args as { request: { url: string } }).request.url).toBe('https://example.test/api/v1/helper/device-info');
      if (server === 'offline') throw new Error('network down');
      return { status: 200, body: JSON.stringify(server()) };
    }
    throw new Error(`unexpected ${cmd}`);
  });
}

beforeEach(() => {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  localStorage.clear();
  resetThisComputerForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.mocked(invoke).mockReset();
  vi.restoreAllMocks();
});

describe('useThisComputer', () => {
  it('the serial falls back to the server value and then to the last-known value offline', async () => {
    mockDevice(LOCAL, () => ({
      status: 'online',
      lastSeenAt: '2026-12-06T09:00:00.000Z',
      serialNumber: '5CG1234XYZ',
      model: 'HP EliteBook 840 G9',
    }));
    const first = renderHook(() => useThisComputer());
    await waitFor(() => expect(first.result.current.serial).toBe('5CG1234XYZ'));
    expect(first.result.current.model).toBe('HP EliteBook 840 G9');
    expect(first.result.current.online).toBe(true);
    expect(first.result.current.lastCheckIn).toBe('2026-12-06T09:00:00.000Z');
    expect(first.result.current.local?.name).toBe('DANA-LT-042');
    first.unmount();

    // No connection: the local facts still load, the server ones come from the last answer.
    resetThisComputerForTests();
    mockDevice(LOCAL, 'offline');
    const offline = renderHook(() => useThisComputer());
    await waitFor(() => expect(offline.result.current.local?.name).toBe('DANA-LT-042'));
    await waitFor(() => expect(offline.result.current.online).toBe(false));
    expect(offline.result.current.serial).toBe('5CG1234XYZ');
    expect(offline.result.current.model).toBe('HP EliteBook 840 G9');
    expect(offline.result.current.lastCheckIn).toBe('2026-12-06T09:00:00.000Z');
  });

  it('local values win over the server', async () => {
    mockDevice({ ...LOCAL, serial: 'C02XK0AAJGH5', model: 'MacBookPro18,3' }, () => ({
      status: 'online',
      serialNumber: 'SERVER-SERIAL',
      model: 'Server model',
    }));
    const { result } = renderHook(() => useThisComputer());
    await waitFor(() => expect(result.current.online).toBe(true));
    expect(result.current.serial).toBe('C02XK0AAJGH5');
    expect(result.current.model).toBe('MacBookPro18,3');
  });

  it('keeps only the server facts in the last-known cache, never ids or the token', async () => {
    mockDevice(LOCAL, () => ({
      id: 'device-1',
      agentId: 'agent-1',
      status: 'online',
      lastSeenAt: '2026-12-06T09:00:00.000Z',
      serialNumber: '5CG1234XYZ',
      model: null,
    }));
    const { result } = renderHook(() => useThisComputer());
    await waitFor(() => expect(result.current.serial).toBe('5CG1234XYZ'));
    const cached = JSON.parse(localStorage.getItem(THIS_COMPUTER_CACHE_KEY) ?? '{}');
    expect(Object.keys(cached).sort()).toEqual(['lastCheckIn', 'model', 'serial']);
  });

  it('ignores a malformed last-known cache', async () => {
    localStorage.setItem(THIS_COMPUTER_CACHE_KEY, '{"serial": 42, "model": ["x"]');
    mockDevice(LOCAL, 'offline');
    const { result } = renderHook(() => useThisComputer());
    await waitFor(() => expect(result.current.local).not.toBeNull());
    expect(result.current.serial).toBeNull();
    expect(result.current.model).toBeNull();
  });
});
