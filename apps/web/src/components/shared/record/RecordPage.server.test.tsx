// @vitest-environment node
/** The pages are drawn on the server first: a pinned record, with a tab that stays mounted, reads no window there. */
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import '@/lib/i18n';
import { RecordPage } from './RecordPage';

it('draws a pinned record with a tab that stays mounted without a browser', () => {
  expect(typeof window).toBe('undefined');
  const html = renderToString(
    <RecordPage<object>
      kind="invoice"
      id="a"
      object="invoice"
      home={{ href: '/', label: 'Home' }}
      testId="doc"
      record={{}}
      status="ready"
      pinned
      breadcrumbs={() => []}
      header={() => ({ title: 'INV-1', scope: { orgId: null }, actions: [] })}
      activeTab="preview"
      onTabChange={() => undefined}
      tabs={() => [
        { id: 'editor', label: 'Editor', icon: null, keepMounted: true, render: () => <p>the editor</p> },
        { id: 'preview', label: 'Preview', icon: null, render: () => <p>the document</p> },
      ]}
    />,
  );
  expect(html).toContain('INV-1');
  expect(html).toContain('the editor');
  expect(html).toContain('the document');
});
