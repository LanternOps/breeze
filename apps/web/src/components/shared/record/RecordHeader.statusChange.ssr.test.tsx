// @vitest-environment node
/** The place for a change of the status is in the first HTML, and empty. */
import '@/lib/i18n';
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import { RecordHeader } from './RecordHeader';

it('draws the header on the server with nothing to read out', () => {
  expect(typeof window).toBe('undefined');
  const html = renderToString(
    <RecordHeader
      kind="policy"
      id="p"
      record={{}}
      spec={{ title: 'Baseline', scope: { orgId: null }, actions: [], status: { label: 'Running', role: 'info' } }}
      can={() => true}
      testId="rec"
    />,
  );
  expect(html).toMatch(/<[a-z]+[^>]*data-status-change=""[^>]*><\/[a-z]+>/);
});
