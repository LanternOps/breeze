import { describe, expect, it } from 'vitest';
import { getOfficeMock } from '../__tests__/officeMock';
import { buildOutlookPreview } from './buildPreview';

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

  it('falls back to a summary variant for unknown tools', async () => {
    const preview = await buildOutlookPreview('some_other_tool', {});
    expect(preview.kind).toBe('summary');
    expect((preview as { description: string }).description.toLowerCase()).toContain('run');
  });
});
