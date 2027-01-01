// @vitest-environment node
/** The pages that move an old address on are rendered on the server first, where there is no address. */
import '@/lib/i18n';
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import IncidentsPage from '../incidents/IncidentsPage';
import SecurityScansPage from './SecurityScansPage';

it.each([
  ['IOC Scans', SecurityScansPage, 'data-testid="security-scans-tab-sweeps"'],
  ['Security Response', IncidentsPage, 'maturity-badge-security_incidents'],
])('%s renders without a window', (name, Page, part) => {
  expect(typeof window).toBe('undefined');
  const html = renderToString(<Page />);
  expect(html).toContain(name);
  expect(html).toContain(part);
});
