import { describe, expect, it } from 'vitest';
import { getOfficeMock } from '../__tests__/officeMock';
import { readEmailIdentity } from '../tech/emailIdentity';
import { OUTLOOK_TOOL_EXECUTORS } from './dispatcher';

describe('an email that is being written has no subject to read at once', () => {
  it.each(['summarize_thread', 'extract_action_items', 'get_message_metadata'])(
    '%s gives the assistant an empty subject, not an object of Office', async (tool) => {
      getOfficeMock().setItem({ subject: 'Offer', body: 'My draft.' }, 'compose');
      expect(await OUTLOOK_TOOL_EXECUTORS[tool]!({})).toMatchObject({ subject: '' });
    },
  );

  it('neither does the technician pane', async () => {
    getOfficeMock().setItem({ subject: 'Offer' }, 'compose');
    expect((await readEmailIdentity()).subject).toBe('');
  });
});
