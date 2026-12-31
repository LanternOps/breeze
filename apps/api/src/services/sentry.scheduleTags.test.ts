import { expect, it } from 'vitest';
import { scrubEvent } from './sentry';

// The scrubber drops the message text, so the row a schedule report is about
// has to arrive as tags.
it('keeps the kind, id and fault of a schedule that cannot be evaluated', () => {
  const tags = {
    event_code: 'schedule_not_evaluable',
    schedule_kind: 'report',
    schedule_row_id: '11111111-1111-4111-8111-111111111111',
    schedule_fault: 'malformed_schedule',
  };
  expect(scrubEvent({ tags }).tags).toEqual(tags);
});
