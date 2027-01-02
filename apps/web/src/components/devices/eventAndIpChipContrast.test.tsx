import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import DeviceEventLogViewer from './DeviceEventLogViewer';
import DeviceIpHistoryTab from './DeviceIpHistoryTab';
import { expectReadable, QUEUE_BASES } from '../../testUtils/themeContrast';

/*
 * The small coloured words of the event log and of the IP history, measured
 * against the real theme tokens (4.5:1, light and dark mode), also in a hovered
 * row. Modelled on tickets/ticketChipContrast.test.tsx.
 */

const answer = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

const event = (id: string, over: Record<string, unknown> = {}) => ({
  id, timestamp: '2026-06-01T10:00:00.000Z', action: 'device.updated', message: 'Updated', category: 'device',
  result: 'success', actor: { type: 'user', name: 'A technician', email: null },
  resource: { type: 'device', id: 'd-1', name: 'pc-1' }, initiatedBy: null, details: null, errorMessage: null, ipAddress: null, ...over,
});

async function showEvents(events: unknown[]) {
  fetchWithAuth.mockResolvedValue(answer({ data: events, pagination: { limit: 50, total: events.length, totalIsLowerBound: false } }));
  render(<DeviceEventLogViewer deviceId="d-1" timezone="UTC" />);
  await screen.findAllByTestId('event-log-row');
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  window.location.hash = '';
});

describe('event log', () => {
  it.each(['device', 'agent', 'script', 'patch', 'alert', 'policy', 'deployment', 'software', 'backup', 'discovery',
    'automation', 'maintenance', 'monitoring', 'ai', 'system'])('category %s', async (category) => {
    await showEvents([event('e1', { category })]);
    expectReadable(category, screen.getByTestId(`event-category-${category}`).className, [], QUEUE_BASES);
  });

  it.each(['manual', 'ai', 'automation', 'policy', 'schedule', 'agent', 'integration'])('source %s', async (initiatedBy) => {
    await showEvents([event('e1', { initiatedBy })]);
    expectReadable(initiatedBy, screen.getByTestId(`event-initiated-by-${initiatedBy}`).className, [], QUEUE_BASES);
  });

  it.each(['failure', 'denied', 'dispatched', 'a result from a newer server'])('result %s', async (result) => {
    await showEvents([event('e1', { result })]);
    expectReadable(result, screen.getByTestId('event-log-result-badge-e1').className, [], QUEUE_BASES);
  });

  it('the reason of a failure, in its row', async () => {
    await showEvents([event('e1', { result: 'failure', errorMessage: 'The disk is full' })]);
    expectReadable('reason', screen.getByText('The disk is full').className, [], QUEUE_BASES);
  });
});

describe('IP history', () => {
  it.each([['dhcp', 'DHCP'], ['static', 'Static'], ['vpn', 'VPN'], ['link-local', 'Link-local'], ['unknown', 'Unknown']])(
    'assignment %s', async (assignmentType, word) => {
      fetchWithAuth.mockResolvedValue(answer({ data: [{
        id: 'ip-1', interfaceName: 'eth0', ipAddress: '192.0.2.10', ipType: 'ipv4', assignmentType,
        firstSeen: '2026-06-01T10:00:00.000Z', lastSeen: '2026-06-02T10:00:00.000Z', isActive: true,
      }] }));
      render(<DeviceIpHistoryTab deviceId="d-1" />);
      await screen.findAllByText('192.0.2.10');
      for (const text of [word, 'IPV4', 'Active']) {
        const chips = screen.getAllByText(text).filter((el) => el.tagName === 'SPAN');
        expect(chips.length, text).toBeGreaterThan(0);
        for (const chip of chips) expectReadable(text, chip.className, [], QUEUE_BASES);
      }
    });

  it.each([['ipv4', true], ['ipv6', false]])('a link-local %s address is marked as a fault: %s', async (ipType, marked) => {
    fetchWithAuth.mockResolvedValue(answer({ data: [{
      id: 'ip-1', interfaceName: 'eth0', ipAddress: 'the address', ipType, assignmentType: 'link-local', isActive: true,
    }] }));
    render(<DeviceIpHistoryTab deviceId="d-1" />);
    await screen.findAllByText('the address');
    const chip = screen.getAllByText('Link-local').find((el) => el.tagName === 'SPAN')!;
    expect(/text-warning-ink/.test(chip.className)).toBe(marked);
  });
});

it.each(['DeviceEventLogViewer.tsx', 'DeviceIpHistoryTab.tsx'])('%s paints with tokens, never with a palette colour or a bright fill as text', (file) => {
  const PALETTE = /(^|[\s'"`:])(text|bg|border|ring)-(red|orange|amber|yellow|green|emerald|sky|blue|violet|purple|pink|rose|lime|teal|cyan|indigo|fuchsia|slate|gray|zinc|neutral|stone)-\d{2,3}/;
  const BRIGHT_TEXT = /(^|[\s'"`:])text-(warning|success)(\/\d+)?(?=[\s'"`]|$)/;
  const offenders = readFileSync(join(import.meta.dirname, file), 'utf8').split('\n')
    .flatMap((line, i) => (PALETTE.test(line) || BRIGHT_TEXT.test(line) ? [`${file}:${i + 1}`] : []));
  expect(offenders).toEqual([]);
});
