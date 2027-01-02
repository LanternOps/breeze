// @vitest-environment node
/**
 * These pages are drawn on the server first, where there is no window, document,
 * address or storage. jsdom has them all, so only this environment notices.
 */
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';

import '@/lib/i18n';
import InvoiceWorkspace from '../../billing/InvoiceWorkspace';
import QuoteWorkspace from '../../billing/quotes/QuoteWorkspace';
import ContractWorkspace from '../../contracts/ContractWorkspace';
import NetworkDeviceDetailPage from '../../devices/NetworkDeviceDetailPage';

it.each([
  ['an invoice', () => <InvoiceWorkspace id="i-1" />, 'invoice-workspace-loading'],
  ['a quote', () => <QuoteWorkspace id="q-1" />, 'quote-workspace-loading'],
  ['a contract', () => <ContractWorkspace contractId="c-1" />, 'contract-workspace-loading'],
  ['a new contract', () => <ContractWorkspace contractId="new" />, 'contract-workspace-title'],
  ['a network asset', () => <NetworkDeviceDetailPage assetId="a-1" />, 'network-device-detail-loading'],
])('the page of %s draws on the server', (_what, page, testId) => {
  expect(typeof window).toBe('undefined');
  expect(renderToString(page())).toContain(`data-testid="${testId}"`);
});
