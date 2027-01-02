import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { MetricHistoryCharts } from './MetricHistoryCharts';
import { fetchWithAuth } from '../../../stores/auth';
import type { Collection } from './types';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

const AT = '2026-09-16T10:00:00.000Z';
const OID = '1.3.6.1.2.1.2.2.1.8';
const collection: Collection = {
  templateId: 'tpl-1', lastPolledAt: AT, pollingInterval: 300, status: 'ok', consecutiveFailures: 0,
  oids: [{
    baseOid: OID, name: 'Port', mode: 'walk', cadence: 'fast', state: 'collecting', observedAt: AT, error: null,
    instances: [1, 2].map((n) => ({ oid: `${OID}.${n}`, instance: String(n), value: '1', valueType: 'gauge32', observedAt: AT })),
  }],
};
const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const ports = { series: Array.from({ length: 9 }, (_, n) => ({ oid: `${OID}.${n + 1}`, instance: String(n + 1), name: 'Port', points: [[AT, 100 - n]] })) };

it('keeps the chosen lines of a chart over a read that failed', async () => {
  const fetchMock = vi.mocked(fetchWithAuth).mockResolvedValue(answer(ports));
  render(<MetricHistoryCharts assetId="a1" collection={collection} timezone="UTC" />);
  // Nine lines, six of them drawn: the person changes one for another.
  await userEvent.click(await screen.findByTestId('chart-line-1'));
  await userEvent.click(screen.getByTestId('chart-line-9'));

  fetchMock.mockResolvedValue(answer({ error: 'No answer' }, 500));
  await userEvent.click(screen.getByTestId('network-detail-chart-range-7d'));
  expect(await screen.findByTestId(`network-detail-chart-error-${OID}`)).toHaveTextContent('No answer');
  // A read that failed is not a chart without values.
  expect(screen.queryByText('No data available')).toBeNull();

  fetchMock.mockResolvedValue(answer(ports));
  await userEvent.click(screen.getByTestId(`network-detail-chart-retry-${OID}`));
  expect(await screen.findByTestId('chart-line-1')).not.toBeChecked();
  expect(screen.getByTestId('chart-line-9')).toBeChecked();
});
