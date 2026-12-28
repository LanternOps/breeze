// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import TimesheetPage from './TimesheetPage';

it('renders on the server, where there is no address', () => {
  const html = renderToString(<TimesheetPage />);
  expect(html).toContain('timesheet-view-unapproved');
  expect(html).toContain('timesheet-week-label');
});
