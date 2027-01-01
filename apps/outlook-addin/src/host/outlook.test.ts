import { describe, expect, it } from 'vitest';
import { outlookHostAdapter } from './outlook';
import { buildOutlookPreview } from '../approval/buildPreview';
import { captureOutlookSubject } from '../chat/captureContext';
import { OUTLOOK_MUTATING_TOOLS, OUTLOOK_TOOL_EXECUTORS } from '../tools/dispatcher';
import { captureOutlookSelectionLabel, subscribeOutlookItemChanged } from './outlookSelection';
import { getOfficeMock } from '../__tests__/officeMock';
import type { HostAdapter } from '@breeze/office-addin-core';

describe('outlookHostAdapter', () => {
  it('satisfies the HostAdapter shape (all 7 members)', () => {
    const adapter: HostAdapter = outlookHostAdapter;
    expect(typeof adapter.captureContext).toBe('function');
    expect(typeof adapter.captureName).toBe('function');
    expect(typeof adapter.buildPreview).toBe('function');
    expect(typeof adapter.captureSelectionAddress).toBe('function');
    expect(typeof adapter.subscribeSelectionChanged).toBe('function');
    expect(adapter.toolExecutors).toBeTypeOf('object');
    expect(adapter.mutatingTools).toBeInstanceOf(Set);
  });

  it('wires the EXISTING Outlook modules (no rewrite)', () => {
    expect(outlookHostAdapter.captureName).toBe(captureOutlookSubject);
    expect(outlookHostAdapter.buildPreview).toBe(buildOutlookPreview);
    expect(outlookHostAdapter.toolExecutors).toBe(OUTLOOK_TOOL_EXECUTORS);
    expect(outlookHostAdapter.mutatingTools).toBe(OUTLOOK_MUTATING_TOOLS);
    expect(outlookHostAdapter.captureSelectionAddress).toBe(captureOutlookSelectionLabel);
    expect(outlookHostAdapter.subscribeSelectionChanged).toBe(subscribeOutlookItemChanged);
  });

  it('exposes the Outlook tool layer with draft_reply as the only mutating tool', () => {
    for (const name of outlookHostAdapter.mutatingTools) {
      expect(outlookHostAdapter.toolExecutors[name]).toBeTypeOf('function');
    }
    expect(outlookHostAdapter.toolExecutors['summarize_thread']).toBeTypeOf('function');
    expect(outlookHostAdapter.mutatingTools.has('summarize_thread')).toBe(false);
    expect(outlookHostAdapter.mutatingTools.has('draft_reply')).toBe(true);
  });

  it('offers the choice to send the email or nothing, in mail vocabulary', () => {
    expect(outlookHostAdapter.contextOptions).toEqual([
      { value: 'selection', label: 'This email' },
      { value: 'none', label: '(none)' },
    ]);
    expect(outlookHostAdapter.documentNoun).toBe('email');
    expect(outlookHostAdapter.composerPlaceholder).toBe('Ask anything about this email…');
  });

  it('notes which email goes with a question, and nothing for "(none)"', async () => {
    const mock = getOfficeMock();
    mock.setItem({ subject: 'Invoice', body: 'Please pay.', internetMessageId: '<1@example.com>' });
    await expect(outlookHostAdapter.captureContext('selection')).resolves.toEqual({
      kind: 'selection',
      text: 'Invoice\n\nPlease pay.',
      title: 'Invoice',
      itemId: '<1@example.com>',
    });
    await expect(outlookHostAdapter.captureContext('none')).resolves.toEqual({ kind: 'none' });
  });

  it('sends an email that is being written, without the object that Outlook has for its subject', async () => {
    getOfficeMock().setItem({ subject: 'Offer', body: 'My draft.' }, 'compose');
    const context = await outlookHostAdapter.captureContext('selection');
    expect(context).toMatchObject({ kind: 'selection', text: 'My draft.' });
    expect(context).not.toHaveProperty('title');
    await expect(outlookHostAdapter.captureName()).resolves.toBeUndefined();
  });

  it('tells two new drafts apart, and knows the same one again', async () => {
    const mock = getOfficeMock();
    const idOfOpen = async () => (await outlookHostAdapter.captureContext('selection'))?.itemId;
    mock.setItem({ body: 'one' }, 'compose');
    const first = await idOfOpen();
    expect(first).toBeTruthy();
    expect(await idOfOpen()).toBe(first);
    mock.switchItem({ body: 'two' }, 'compose');
    expect(await idOfOpen()).not.toBe(first);
  });

  it('formatContextChip shows the subject verbatim and mail vocabulary', () => {
    const fmt = outlookHostAdapter.formatContextChip;
    expect(fmt).toBeTypeOf('function');
    if (!fmt) return;
    // A subject containing `!` must NOT be parsed as an Excel address.
    expect(fmt('selection', 'Re: Urgent! Read this')).toBe('Re: Urgent! Read this');
    expect(fmt('selection', undefined)).toBe('This email');
    expect(fmt('none', undefined)).toBe('(none)');
  });

  it('buildPreview returns a text card carrying the body for draft_reply', async () => {
    const preview = await outlookHostAdapter.buildPreview('draft_reply', { body: 'Hi there.' });
    expect(preview.kind).toBe('text');
    expect((preview as { after: string }).after).toBe('Hi there.');
  });
});
