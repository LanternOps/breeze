// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import '../../../lib/i18n';
import { ContractsList } from '../../contracts/ContractsList';
import { InvoicesPage } from '../InvoicesPage';
import { QuotesPage } from '../quotes/QuotesPage';

describe.each([
  ['invoices', InvoicesPage],
  ['quotes', QuotesPage],
  ['contracts', ContractsList],
])('the %s list, drawn by the server', (name, Page) => {
  it.each([undefined, 'org-9'])('needs no window (organization: %s)', (lockedOrgId) => {
    expect(typeof window).toBe('undefined');
    expect(renderToString(<Page lockedOrgId={lockedOrgId} />)).toContain(`data-testid="${name}-page"`);
  });
});
