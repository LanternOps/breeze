import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { WISP_TIMELINE_POST_KINDS, type WispTimelinePost } from '@breeze/shared';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', () => ({ fetchWithAuth: fetchMock }));

import { fetchWispTimeline, postProvenance, splitTimelinePage } from './wispTimeline';
import WispPost from './WispPost';

// #12956 W03b (plan D12): the after-action post kind, and an older client on a page of kinds it does not know.

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
const wirePost = (id: string, kind: string, extra: Record<string, unknown> = {}) => ({
  source: 'post', id, kind, title: `title ${id}`, body: `body ${id}`, link: null, sections: null,
  concernId: null, orgId: 'o-1', read: false, createdAt: '2026-12-02T09:00:00.000Z', ...extra,
});

beforeEach(() => fetchMock.mockReset());

describe('the timeline client: action_report posts (W03b)', () => {
  it('knows the kind the shared contract names', () => {
    expect(WISP_TIMELINE_POST_KINDS).toContain('action_report');
  });

  it('keeps an action_report post with its text, org and read flag', async () => {
    fetchMock.mockResolvedValue(ok({ data: { items: [wirePost('p-1', 'action_report')], nextCursor: null } }));
    const page = await fetchWispTimeline('th-1', {});
    expect(page.items).toEqual([expect.objectContaining({ kind: 'action_report', title: 'title p-1', body: 'body p-1', orgId: 'o-1', read: false })]);
  });
});

describe('an older client on a post kind it does not know (W03b)', () => {
  it('a page holding only unknown kinds still loads: no throw, one neutral post each, none of the server text kept', async () => {
    fetchMock.mockResolvedValue(ok({
      data: { items: [wirePost('p-1', 'brand_new_kind'), wirePost('p-2', 'another_kind', { body: 'secret text' })], nextCursor: 'n' },
    }));
    const page = await fetchWispTimeline('th-1', {});
    expect(page.items).toHaveLength(2);
    for (const item of page.items) {
      expect(item).toMatchObject({ source: 'post', title: '', body: null, link: null, sections: null, concernId: null });
    }
    expect(page.nextCursor).toBe('n');
    // They keep their place in the timeline, so a page of them is not "empty history".
    expect(splitTimelinePage(page.items).posts).toHaveLength(2);
  });

  it('an unknown kind with no title is still kept (nothing of it is shown anyway)', async () => {
    const { title: _title, ...untitled } = wirePost('p-1', 'brand_new_kind');
    fetchMock.mockResolvedValue(ok({ data: { items: [untitled], nextCursor: null } }));
    const page = await fetchWispTimeline('th-1', {});
    expect(page.items).toHaveLength(1);
  });

  it('a mixed page keeps the known posts as they are', async () => {
    fetchMock.mockResolvedValue(ok({ data: { items: [wirePost('p-1', 'nudge'), wirePost('p-2', 'brand_new_kind')], nextCursor: null } }));
    const page = await fetchWispTimeline('th-1', {});
    expect(page.items.map((i) => (i as WispTimelinePost).kind)).toEqual(['nudge', 'unknown']);
    expect(page.items[0]).toMatchObject({ title: 'title p-1', body: 'body p-1' });
  });

  it('a row with an unknown source is still dropped, and a page of only those is still a contract break', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(ok({ data: { items: [{ source: 'other', id: 'z', createdAt: '2026-12-02T09:00:00.000Z' }], nextCursor: null } }));
    await expect(fetchWispTimeline('th-1', {})).rejects.toThrow(/malformed/);
    err.mockRestore();
  });

  it('renders one neutral line for an unknown kind: no server text, no link, no brief card', async () => {
    fetchMock.mockResolvedValue(ok({ data: { items: [wirePost('p-1', 'brand_new_kind', { link: '/somewhere' })], nextCursor: null } }));
    const page = await fetchWispTimeline('th-1', {});
    render(<WispPost post={page.items[0] as WispTimelinePost} />);
    const root = screen.getByTestId('wisp-post');
    expect(root).toHaveAttribute('data-kind', 'unknown');
    expect(screen.getByTestId('wisp-post-unknown')).toHaveTextContent('Wisp posted an update this version of the app cannot show yet.');
    expect(root.textContent).not.toMatch(/brand_new_kind|title p-1|body p-1/);
    expect(screen.queryByTestId('wisp-post-open')).toBeNull();
    expect(screen.queryByTestId('wisp-brief-card')).toBeNull();
  });
});

describe('WispPost: an action_report (W03b)', () => {
  const report: WispTimelinePost = {
    source: 'post', id: 'p-1', kind: 'action_report', title: 'Wisp restarted a service under your policy',
    body: 'Handled by Wisp under your policy.', link: null, sections: null, concernId: null, orgId: 'o-1', read: null,
    createdAt: new Date(Date.now() - 3600_000).toISOString(),
  };

  it('says it is an action report, shows the server-written title and body as literal text', () => {
    render(<WispPost post={report} />);
    expect(screen.getByTestId('wisp-post')).toHaveAttribute('data-kind', 'action_report');
    expect(screen.getByText('Action report')).toBeInTheDocument();
    expect(screen.getByTestId('wisp-post-title')).toHaveTextContent('Wisp restarted a service under your policy');
    expect(screen.getByTestId('wisp-post-body')).toHaveTextContent('Handled by Wisp under your policy.');
  });

  it('is not labelled as the morning brief', () => {
    render(<WispPost post={report} />);
    expect(screen.queryByText('Morning brief')).toBeNull();
  });
});

describe('action_report posts: provenance and the follow-up post (W03b fix round 1)', () => {
  const provenance = {
    auditId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', initiatedBy: 'policy', agentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    grantId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', grantRevisionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    runId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', promotionId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    reservationId: '11111111-1111-4111-8111-111111111111', policySnapshotDigest: 'abcdef0123456789',
  };
  const link = '/ai/wisp/thread/th-1#concern=con-1';

  it('parses provenance onto an action_report post and keeps it available to code', async () => {
    fetchMock.mockResolvedValue(ok({ data: { items: [wirePost('p-1', 'action_report', { provenance, link })], nextCursor: null } }));
    const page = await fetchWispTimeline('th-1', {});
    expect(postProvenance(page.items[0] as WispTimelinePost)).toEqual(provenance);
  });

  it('a null or absent provenance reads as none, and a malformed one is not kept', async () => {
    fetchMock.mockResolvedValue(ok({ data: { items: [
      wirePost('p-1', 'action_report', { provenance: null }),
      wirePost('p-2', 'action_report'),
      wirePost('p-3', 'action_report', { provenance: 'oops' }),
    ], nextCursor: null } }));
    const page = await fetchWispTimeline('th-1', {});
    expect(page.items.map((i) => postProvenance(i as WispTimelinePost))).toEqual([null, null, null]);
  });

  it('never renders any provenance value', async () => {
    fetchMock.mockResolvedValue(ok({ data: { items: [wirePost('p-1', 'action_report', { provenance, link })], nextCursor: null } }));
    const page = await fetchWispTimeline('th-1', {});
    render(<WispPost post={page.items[0] as WispTimelinePost} />);
    const text = screen.getByTestId('wisp-post').innerHTML;
    for (const value of Object.values(provenance)) expect(text).not.toContain(value);
    expect(text).not.toMatch(/provenance|auditId|initiatedBy/);
  });

  it.each([
    'Wisp restarted a service and it stayed running',
    'A service Wisp restarted did not stay running',
    'Wisp restart failed',
  ])('a follow-up post titled "%s" beside the first report for the same intent: both are kept and shown', async (followUp) => {
    fetchMock.mockResolvedValue(ok({ data: { items: [
      wirePost('p-2', 'action_report', { title: followUp, body: 'Follow-up sentence.', link, provenance, createdAt: '2026-12-02T09:30:00.000Z' }),
      wirePost('p-1', 'action_report', { title: 'Wisp restarted a service', body: 'First sentence.', link, provenance }),
    ], nextCursor: null } }));
    const page = await fetchWispTimeline('th-1', {});
    expect(page.items).toHaveLength(2);
    const { container } = render(<>{page.items.map((item) => <WispPost key={item.id} post={item as WispTimelinePost} />)}</>);
    const titles = [...container.querySelectorAll('[data-testid="wisp-post-title"]')].map((n) => n.textContent);
    expect(titles).toEqual([followUp, 'Wisp restarted a service']);
  });
});
