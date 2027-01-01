import { describe, expect, it } from 'vitest';
import { getOfficeMock, selectInDraft } from '../__tests__/officeMock';
import { buildOutlookPreview } from './buildPreview';

const INSERTED = 'Inserted in your draft at the cursor, or at the top if Outlook no longer knows where it was';

describe('buildOutlookPreview', () => {
  it('returns a text variant carrying the full reply body for draft_reply', async () => {
    const body = 'Thanks, I will get back to you tomorrow.';
    const preview = await buildOutlookPreview('draft_reply', { body });
    expect(preview.kind).toBe('text');
    expect(preview.toolName).toBe('draft_reply');
    // The user approves the ACTUAL email prose, not a truncated summary.
    expect((preview as { after: string }).after).toBe(body);
    // No existing draft → no before block.
    expect((preview as { before?: string }).before).toBeUndefined();
  });

  it('keeps the full body even when long (not truncated to a snippet)', async () => {
    const body = 'A'.repeat(500);
    const preview = await buildOutlookPreview('draft_reply', { body });
    expect(preview.kind).toBe('text');
    expect((preview as { after: string }).after).toBe(body);
    expect((preview as { after: string }).after.length).toBe(500);
  });

  it('marks a reply-all draft in the text target', async () => {
    const preview = await buildOutlookPreview('draft_reply', {
      body: 'Reply to everyone.',
      replyAll: true,
    });
    expect(preview.kind).toBe('text');
    expect((preview as { target: string }).target.toLowerCase()).toContain('all');
  });

  it('uses a plain Reply target when not reply-all', async () => {
    const preview = await buildOutlookPreview('draft_reply', { body: 'Hi' });
    expect(preview.kind).toBe('text');
    expect((preview as { target: string }).target).toMatch(/^Reply\b/);
    expect((preview as { target: string }).target.toLowerCase()).not.toContain('reply all');
  });

  it('names the message the reply is for (subject and sender) on the card', async () => {
    getOfficeMock().setItem(
      { subject: 'Invoice 4471 overdue', from: { displayName: 'Dana Ruiz', emailAddress: 'dana@vendor.example' } },
      'read',
    );
    const preview = await buildOutlookPreview('draft_reply', { body: 'Paid today.' });
    const target = (preview as { target: string }).target;
    expect(target).toContain('Invoice 4471 overdue');
    expect(target).toContain('Dana Ruiz');
    expect(target).toContain('dana@vendor.example');
  });

  it('refuses at apply time when a different message is open than at proposal', async () => {
    const mock = getOfficeMock();
    mock.setItem({ subject: 'First', from: { displayName: 'A', emailAddress: 'a@x.example' } }, 'read');
    const preview = await buildOutlookPreview('draft_reply', { body: 'Hi' });
    expect(preview.targetCheck).toBeTypeOf('function');
    await expect(preview.targetCheck!()).resolves.toBeNull();

    mock.switchItem({ subject: 'Second', from: { displayName: 'B', emailAddress: 'b@x.example' } }, 'read');
    await expect(preview.targetCheck!()).resolves.toMatch(/open email changed/i);
  });

  it('refuses at apply time when the same item object now holds a different message', async () => {
    const item = getOfficeMock().setItem({ subject: 'First', internetMessageId: '<first@x.example>' }, 'read');
    const preview = await buildOutlookPreview('draft_reply', { body: 'Hi' });
    await expect(preview.targetCheck!()).resolves.toBeNull();
    item.internetMessageId = '<second@x.example>';
    await expect(preview.targetCheck!()).resolves.toMatch(/open email changed/i);
  });

  it('refuses at apply time when no message is open any more', async () => {
    getOfficeMock().setItem({ subject: 'First' }, 'read');
    const preview = await buildOutlookPreview('draft_reply', { body: 'Hi' });
    const g = globalThis as { Office?: { context?: { mailbox?: unknown } } };
    if (g.Office?.context) g.Office.context.mailbox = undefined;
    await expect(preview.targetCheck!()).resolves.toMatch(/open email changed/i);
  });

  it('binds a compose-mode draft to the draft that was open at proposal', async () => {
    const mock = getOfficeMock();
    mock.setItem({ subject: 'Draft' }, 'compose');
    const preview = await buildOutlookPreview('draft_reply', { body: 'Hi' });
    expect((preview as { target: string }).target.toLowerCase()).toContain('draft');
    await expect(preview.targetCheck!()).resolves.toBeNull();
    mock.switchItem({ subject: 'Other draft' }, 'compose');
    await expect(preview.targetCheck!()).resolves.toMatch(/open email changed/i);
  });

  it('in a draft, says that the text is inserted at the cursor, or at the top', async () => {
    getOfficeMock().setItem({ body: 'my own two paragraphs' }, 'compose');
    const preview = await buildOutlookPreview('draft_reply', { body: 'An ending.', replyAll: true });
    expect(preview).toMatchObject({ kind: 'text', target: INSERTED, after: 'An ending.' });
    expect((preview as { before?: string }).before).toBeUndefined();
  });

  it('in a draft with selected text, shows the text that goes, and refuses when other text is selected by then', async () => {
    const item = getOfficeMock().setItem({ body: 'keep this, lose that' }, 'compose');
    selectInDraft(item, 11, 20);
    const preview = await buildOutlookPreview('draft_reply', { body: 'new' });
    expect(preview).toMatchObject({ target: 'Replaces the text selected in your draft', before: 'lose that' });
    await expect(preview.targetCheck!()).resolves.toBeNull();
    selectInDraft(item, 0, 20);
    await expect(preview.targetCheck!()).resolves.toMatch(/no longer the text selected in your draft.*select it again/i);
  });

  it.each(['nothing is selected', 'the cursor is in the subject line', 'the selection cannot be read'])(
    'refuses to replace selected text when %s by then',
    async (why) => {
      const mock = getOfficeMock();
      const item = mock.setItem({ body: 'keep this, lose that' }, 'compose');
      selectInDraft(item, 11, 20);
      const preview = await buildOutlookPreview('draft_reply', { body: 'new' });
      if (why.startsWith('nothing')) selectInDraft(item, 20);
      else if (why.includes('subject')) item.selectionSource = 'subject';
      else mock.failSelectionGet = true;
      await expect(preview.targetCheck!()).resolves.toMatch(/select it again/i);
    },
  );

  it('refuses to insert over text that was selected after the card was made', async () => {
    const item = getOfficeMock().setItem({ body: 'keep this' }, 'compose');
    const preview = await buildOutlookPreview('draft_reply', { body: 'new' });
    await expect(preview.targetCheck!()).resolves.toBeNull();
    selectInDraft(item, 0, 4);
    await expect(preview.targetCheck!()).resolves.toMatch(/now selected in your draft/i);
  });

  it.each(['the cursor is in the subject line', 'the selection cannot be read'])(
    'does not promise the cursor when %s',
    async (why) => {
      const mock = getOfficeMock();
      const item = mock.setItem({ body: 'mine' }, 'compose');
      if (why.includes('subject')) item.selectionSource = 'subject';
      else mock.failSelectionGet = true;
      const preview = await buildOutlookPreview('draft_reply', { body: 'new' });
      expect((preview as { before?: string }).before).toBeUndefined();
      expect((preview as { target: string }).target).toMatch(/at the cursor or at the top/);
      expect((preview as { target: string }).target).toMatch(/selected text is replaced/);
    },
  );

  it('a rewrite shows the draft before and after, and is refused when the draft changed since', async () => {
    const item = getOfficeMock().setItem({ body: 'my own two paragraphs' }, 'compose');
    const preview = await buildOutlookPreview('draft_reply', { body: 'Better.', replaceDraft: true });
    expect(preview).toMatchObject({
      kind: 'text',
      target: 'Replaces your draft',
      before: 'my own two paragraphs',
      after: 'Better.',
    });
    await expect(preview.targetCheck!()).resolves.toBeNull();
    item.bodyText = 'my own two paragraphs, and more';
    await expect(preview.targetCheck!()).resolves.toMatch(/draft changed/i);
  });

  it('falls back to a summary variant for unknown tools', async () => {
    const preview = await buildOutlookPreview('some_other_tool', {});
    expect(preview.kind).toBe('summary');
    expect((preview as { description: string }).description.toLowerCase()).toContain('run');
  });
});
