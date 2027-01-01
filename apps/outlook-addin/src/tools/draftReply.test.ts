import { describe, expect, it } from 'vitest';
import { getOfficeMock, htmlToText, selectInDraft } from '../__tests__/officeMock';
import { draftReply } from './draftReply';

describe('draft_reply — mode-dependent (mutating)', () => {
  it('read mode → opens a single reply form via displayReplyForm', async () => {
    const mock = getOfficeMock();
    mock.setItem({ subject: 'Original', body: 'Question?' }, 'read');
    const result = (await draftReply({ body: 'Here is my answer.' })) as { mode: string };
    expect(result.mode).toBe('read');
    expect(mock.displayedReplies).toEqual([{ all: false, htmlBody: '<p>Here is my answer.</p>' }]);
    // Read mode never writes the open body.
    expect(mock.composeSetBodies).toEqual([]);
  });

  it('read mode + replyAll → opens a reply-all form', async () => {
    const mock = getOfficeMock();
    mock.setItem({ subject: 'Original', body: 'Question?' }, 'read');
    await draftReply({ body: 'Reply to everyone.', replyAll: true });
    expect(mock.displayedReplies).toEqual([{ all: true, htmlBody: '<p>Reply to everyone.</p>' }]);
  });

  it('compose mode → writes into the open draft at the cursor', async () => {
    const mock = getOfficeMock();
    mock.setItem({ subject: 'Draft', body: '' }, 'compose');
    const result = (await draftReply({ body: 'My drafted reply.' })) as { mode: string };
    expect(result.mode).toBe('compose');
    expect(mock.item.bodyText).toBe('My drafted reply.');
    // Compose mode never opens a reply form (it doesn't exist on the item).
    expect(mock.displayedReplies).toEqual([]);
  });

  it('compose mode ignores replyAll (no reply form in compose)', async () => {
    const mock = getOfficeMock();
    mock.setItem({ subject: 'Draft', body: '' }, 'compose');
    await draftReply({ body: 'Drafted.', replyAll: true });
    expect(mock.item.bodyText).toBe('Drafted.');
    expect(mock.displayedReplies).toEqual([]);
  });

  it('compose mode rejects when the write fails (no false success)', async () => {
    const mock = getOfficeMock();
    mock.setItem({ subject: 'Draft', body: '' }, 'compose');
    mock.failBodySet = true;
    // The write failed → the body was never written, so the tool must reject
    // (chatController collapses this to { status:'error' }) rather than report
    // a false success.
    await expect(draftReply({ body: 'Never written.' })).rejects.toThrow(/setAsync failed/);
    expect(mock.item.bodyText).toBe('');
  });

  it('compose mode inserts at the cursor and keeps everything the person had written', async () => {
    const mock = getOfficeMock();
    const item = mock.setItem({ body: 'my own first part\n\nmy own ending' }, 'compose');
    selectInDraft(item, 'my own first part\n\n'.length);
    await draftReply({ body: 'One.\n\nTwo.\n\n' });
    expect(item.bodyText).toBe('my own first part\n\nOne.\n\nTwo.my own ending');
    expect(mock.composeSetBodies).toEqual([]);
  });

  it('compose mode puts a text without paragraphs into the sentence, not into a paragraph of its own', async () => {
    const mock = getOfficeMock();
    const item = mock.setItem({ body: 'We meet on Monday.' }, 'compose');
    selectInDraft(item, 11, 17);
    await draftReply({ body: 'Tuesday <10:00> ' });
    expect(mock.composeInserted).toEqual(['Tuesday &lt;10:00&gt;&nbsp;']);
    await draftReply({ body: 'one\ntwo' });
    expect(mock.composeInserted[1]).toBe('one<br>two');
  });

  it('compose mode replaces the draft only when a rewrite was asked for', async () => {
    const mock = getOfficeMock();
    const item = mock.setItem({ body: 'my own two paragraphs' }, 'compose');
    await draftReply({ body: 'Rewritten.', replaceDraft: 'yes' });
    expect(item.bodyText).toContain('my own two paragraphs');
    await draftReply({ body: 'Rewritten.', replaceDraft: true });
    expect(item.bodyText).toBe('Rewritten.');
  });

  it('compose mode writes plain text into a plain-text draft', async () => {
    const item = getOfficeMock().setItem({ body: '', bodyType: 'text' }, 'compose');
    await draftReply({ body: 'a < b\n\nRegards' });
    expect(item.bodyText).toBe('a < b\n\nRegards');
  });

  it('compose mode never replaces the draft because inserting is not available', async () => {
    const item = getOfficeMock().setItem({ body: 'mine' }, 'compose');
    item.body.setSelectedDataAsync = undefined;
    await expect(draftReply({ body: 'x' })).rejects.toThrow(/insert/i);
    expect(item.bodyText).toBe('mine');
  });

  it('the reply keeps its paragraphs and line breaks', async () => {
    const mock = getOfficeMock();
    mock.setItem({ subject: 'Original' }, 'read');
    const body = 'Hello Sam,\n\nFirst paragraph.\r\n\r\nSecond paragraph.\n\nRegards,\nAlex';
    await draftReply({ body });
    const { htmlBody } = mock.displayedReplies[0]!;
    const doc = new DOMParser().parseFromString(htmlBody, 'text/html');
    expect(doc.querySelectorAll('p')).toHaveLength(4);
    expect(doc.querySelectorAll('br')).toHaveLength(1);
    expect(htmlToText(htmlBody)).toBe(body.replace(/\r/g, ''));
  });

  it('nothing in the answer is read as HTML', async () => {
    const mock = getOfficeMock();
    mock.setItem({ subject: 'Original' }, 'read');
    const body = '<b>bold</b> &amp; <img src=x onerror=alert(1)> "quoted"';
    await draftReply({ body });
    const { htmlBody } = mock.displayedReplies[0]!;
    const doc = new DOMParser().parseFromString(htmlBody, 'text/html');
    expect(doc.querySelectorAll('b, img')).toHaveLength(0);
    expect(htmlToText(htmlBody)).toBe(body);
  });

  it('keeps the indentation of a line', async () => {
    const mock = getOfficeMock();
    mock.setItem({ subject: 'Original' }, 'read');
    await draftReply({ body: 'List:\n  - one\n  \n\n  - two\n' });
    expect(htmlToText(mock.displayedReplies[0]!.htmlBody)).toBe('List:\n\u00a0\u00a0- one\n\n\u00a0\u00a0- two');
  });

  it('returns a clear error when neither path is available', async () => {
    const mock = getOfficeMock();
    // Seed a read item, then strip both reply forms so neither path exists —
    // mutatingTools is a static Set, so the executor must self-guard.
    mock.setItem({ subject: 'Stuck', body: '' }, 'read');
    mock.item.displayReplyForm = undefined;
    mock.item.displayReplyAllForm = undefined;
    const result = (await draftReply({ body: 'No path.' })) as { error?: string };
    expect(typeof result.error).toBe('string');
    expect(result.error).toBeTruthy();
  });

  it('rejects an empty body', async () => {
    getOfficeMock().setItem({ subject: 'x', body: '' }, 'read');
    await expect(draftReply({ body: '' })).rejects.toThrow();
  });

  it('re-reads mailbox.item after an item switch (pinned-pane rebinding)', async () => {
    const mock = getOfficeMock();
    mock.setItem({ subject: 'First', body: '' }, 'read');
    // Switch to a COMPOSE item (fires ItemChanged); the executor must bind the
    // NEW item — proving it re-reads mailbox.item rather than caching it.
    mock.switchItem({ subject: 'Second', body: '' }, 'compose');
    const result = (await draftReply({ body: 'Bound to the new item.' })) as { mode: string };
    expect(result.mode).toBe('compose');
    expect(mock.item.bodyText).toBe('Bound to the new item.');
    expect(mock.displayedReplies).toEqual([]);
  });
});
