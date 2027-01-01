// @vitest-environment node
/** The page is rendered on the server first: it may not read `window`, `location` or storage while it renders. */
import '@/lib/i18n';
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import ScriptProposalDetail from './ScriptProposalDetail';

it('draws the loading state of the record on the server, without a window', () => {
  expect(typeof window).toBe('undefined');
  const html = renderToString(<ScriptProposalDetail proposalId="proposal-1" />);
  expect(html).toContain('data-testid="script-proposal-loading"');
  expect(html).toContain('Script proposal</h1>');
});
