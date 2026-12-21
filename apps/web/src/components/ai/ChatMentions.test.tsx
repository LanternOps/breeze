import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WispMention, WispTimelinePost } from '@breeze/shared';

const nav = vi.hoisted(() => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/navigation', () => nav);

import AiChatMessages from './AiChatMessages';
import { ChatMentionsProvider, MentionText } from './ChatMentions';
import { mentionIndex } from './mentionIndex';
import WispPost from '../wisp/WispPost';

const FS: WispMention = { name: 'NW-FS-01', kind: 'device', id: 'd1', href: '/devices/d1', label: 'NW-FS-01', status: 'offline' };
const TICKET: WispMention = { name: 'T-2026-0001', kind: 'ticket', id: 't1', href: '/tickets/t1', label: '#T-2026-0001 Slow', status: 'new' };
const reply = [
  { id: 'u1', role: 'user', content: 'file server?', createdAt: new Date() },
  { id: 'a1', role: 'assistant', content: '**NW-FS-01** is full, see T-2026-0001.', createdAt: new Date() },
];
const chat = <AiChatMessages messages={reply as never} pendingApproval={null} onApprove={() => {}} onReject={() => {}} layout="page" />;
const withNames = (ui: React.ReactNode) => <ChatMentionsProvider value={mentionIndex([FS, TICKET])}>{ui}</ChatMentionsProvider>;

beforeEach(() => nav.navigateTo.mockReset());

describe('live names in chat', () => {
  it('links the devices and tickets a reply names, in this tab', () => {
    render(withNames(chat));
    const device = screen.getByRole('link', { name: /NW-FS-01/ });
    expect(device).toHaveAttribute('href', '/devices/d1');
    expect(device).not.toHaveAttribute('target');
    expect(screen.getByRole('link', { name: /T-2026-0001/ })).toHaveAttribute('href', '/tickets/t1');
  });

  it('marks a device that is offline now, in words and not only by colour', () => {
    render(withNames(chat));
    const link = screen.getByRole('link', { name: 'NW-FS-01 (Offline)' });
    expect(link.querySelector('[data-state="offline"]')).not.toBeNull();
  });

  it('does not mark an online device: a green dot beside a failing server reads as "fine"', () => {
    render(<ChatMentionsProvider value={mentionIndex([{ ...FS, status: 'online' }])}>{chat}</ChatMentionsProvider>);
    const link = screen.getByRole('link', { name: 'NW-FS-01' });
    expect(link.querySelector('[data-state]')).toBeNull();
    expect(link).toHaveAttribute('title', 'NW-FS-01 · Online');
  });

  it('leaves the reply as plain text where no names are known', () => {
    render(chat);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('NW-FS-01')).toBeInTheDocument();
  });

  it('a link the model wrote to a page in this app still goes nowhere', () => {
    render(withNames(<AiChatMessages messages={[{ id: 'a1', role: 'assistant', content: '[open](/devices/d9)', createdAt: new Date() }] as never} pendingApproval={null} onApprove={() => {}} onReject={() => {}} />));
    expect(screen.getByRole('link', { name: 'open' })).toHaveAttribute('href', '#');
  });

  it('links names in a post Wisp sent by itself', () => {
    const post = { source: 'post', id: 'p1', kind: 'nudge', title: 'Disk', body: 'NW-FS-01 is 94% full', link: null, sections: null, concernId: null, orgId: null, read: true, createdAt: new Date().toISOString() } as unknown as WispTimelinePost;
    render(withNames(<WispPost post={post} />));
    expect(screen.getByRole('link', { name: /NW-FS-01/ })).toHaveAttribute('href', '/devices/d1');
  });

  it('links names in the morning brief', () => {
    const post = { source: 'post', id: 'p1', kind: 'brief', title: 'Morning', body: '', link: null, sections: [{ heading: 'Needs you', lines: ['NW-FS-01 is 94% full'] }], concernId: null, orgId: null, read: true, createdAt: new Date().toISOString() } as unknown as WispTimelinePost;
    render(withNames(<WispPost post={post} />));
    expect(screen.getByRole('link', { name: /NW-FS-01/ })).toBeInTheDocument();
  });

  it('MentionText outside a provider is the text', () => {
    const { container } = render(<p><MentionText text="NW-FS-01" /></p>);
    expect(container.innerHTML).toBe('<p>NW-FS-01</p>');
  });
});
