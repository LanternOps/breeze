import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { WispTimelinePost } from '@breeze/shared';
import WispPost from './WispPost';
import { installAstroClientRouterStandIn } from '../../__tests__/astroClientRouterStandIn';

const base: WispTimelinePost = {
  source: 'post',
  id: 'p-1',
  kind: 'nudge',
  title: 'Disk almost full on FS-01',
  body: 'C: is at 96%.',
  link: '/ai/wisp/thread/th-1#concern=c-1',
  sections: null,
  concernId: 'c-1',
  orgId: 'o-1',
  read: null,
  createdAt: new Date(Date.now() - 3600_000).toISOString(),
};

const post = (over: Partial<WispTimelinePost>): WispTimelinePost => ({ ...base, ...over });
const sections = [{ heading: 'Overnight', lines: ['all quiet'] }];

describe('WispPost', () => {
  it('renders a brief with sections through the brief card, never stale', () => {
    const old = new Date(Date.now() - 30 * 3600_000).toISOString();
    render(<WispPost post={post({ kind: 'brief', sections, createdAt: old })} />);
    const root = screen.getByTestId('wisp-post');
    expect(root.getAttribute('data-kind')).toBe('brief');
    expect(root.querySelector('[data-testid="wisp-brief-card"]')).not.toBeNull();
    expect(screen.getAllByTestId('wisp-brief-section')).toHaveLength(1);
    expect(screen.queryByTestId('wisp-brief-stale')).toBeNull();
  });

  it('falls back to a plain post for a brief with null sections', () => {
    render(<WispPost post={post({ kind: 'brief', sections: null, title: 'Brief T', body: 'Brief B' })} />);
    expect(screen.queryByTestId('wisp-brief-card')).toBeNull();
    expect(screen.getByText('Morning brief')).toBeTruthy();
    expect(screen.getByTestId('wisp-post-title').textContent).toBe('Brief T');
    expect(screen.getByTestId('wisp-post-body').textContent).toBe('Brief B');
  });

  it('falls back to a plain post for a brief with empty sections', () => {
    render(<WispPost post={post({ kind: 'brief', sections: [] })} />);
    expect(screen.queryByTestId('wisp-brief-card')).toBeNull();
    expect(screen.getByTestId('wisp-post').tagName).toBe('ARTICLE');
  });

  it('renders a nudge with eyebrow, title, body and relative link', () => {
    render(<WispPost post={post({})} />);
    const root = screen.getByTestId('wisp-post');
    expect(root.getAttribute('data-kind')).toBe('nudge');
    expect(root.className).not.toMatch(/\bborder\b/);
    expect(root.className).not.toMatch(/\bbg-card\b/);
    expect(screen.getByText('Nudge')).toBeTruthy();
    expect(screen.getByTestId('wisp-post-sent').textContent).toMatch(/^Sent /);
    expect(screen.getByTestId('wisp-post-title').textContent).toBe('Disk almost full on FS-01');
    expect(screen.getByTestId('wisp-post-body').textContent).toBe('C: is at 96%.');
    const open = screen.getByTestId('wisp-post-open');
    expect(open.getAttribute('href')).toBe('/ai/wisp/thread/th-1#concern=c-1');
    expect(open.textContent).toBe('Open');
  });

  it('renders a digest', () => {
    render(<WispPost post={post({ kind: 'digest', title: 'Weekly digest' })} />);
    expect(screen.getByTestId('wisp-post').getAttribute('data-kind')).toBe('digest');
    expect(screen.getByText('Digest')).toBeTruthy();
    expect(screen.getByTestId('wisp-post-title').textContent).toBe('Weekly digest');
    expect(screen.getByTestId('wisp-post-body')).toBeTruthy();
    expect(screen.getByTestId('wisp-post-open')).toBeTruthy();
  });

  // The server links a digest to its own bare thread (`webDeepLink(threadId, null)`):
  // followed as is, "Open" reloads the thread the user is already reading.
  it("a digest's Open goes to the waiting concerns (#needs-you), not to this same thread", () => {
    render(<WispPost post={post({ kind: 'digest', title: 'Wisp: 5 concerns waiting', link: '/ai/wisp/thread/th-1', concernId: null })} />);
    expect(screen.getByTestId('wisp-post-open').getAttribute('href')).toBe('#needs-you');
  });

  it('a digest with no usable link still opens the waiting concerns', () => {
    render(<WispPost post={post({ kind: 'digest', link: null, concernId: null })} />);
    expect(screen.getByTestId('wisp-post-open').getAttribute('href')).toBe('#needs-you');
  });

  // #12956: the server's digest link names the concerns behind it.
  it("a digest whose link names its concerns opens a review of them on this page", () => {
    render(<WispPost post={post({ kind: 'digest', link: '/ai/wisp/thread/th-1#review=c-1,c-2', concernId: null })} />);
    expect(screen.getByTestId('wisp-post-open').getAttribute('href')).toBe('#review=c-1,c-2');
  });

  it("only ids that pass the id rule reach the digest's link", () => {
    render(<WispPost post={post({ kind: 'digest', link: '/ai/wisp/thread/th-1#review=c-1,<script>,c-2,..%2Fx', concernId: null })} />);
    expect(screen.getByTestId('wisp-post-open').getAttribute('href')).toBe('#review=c-1,c-2');
  });

  it.each([
    '/ai/wisp/thread/th-1#review=',
    '/ai/wisp/thread/th-1#review=%3Cimg%3E',
    '/ai/wisp/thread/th-1#reviewx=c-1',
    '/ai/wisp/thread/th-1#needs-you',
  ])("a digest link into its thread that names no valid concern (%s) opens the waiting concerns", (link) => {
    render(<WispPost post={post({ kind: 'digest', link, concernId: null })} />);
    expect(screen.getByTestId('wisp-post-open').getAttribute('href')).toBe('#needs-you');
  });

  // Astro's ClientRouter turns a same-page fragment click into a bare
  // history.pushState: no hashchange, so the rail drawer, the section scroll
  // and the concern row never hear about it (HashLink.tsx has the mechanism).
  describe('Open under the Astro ClientRouter', () => {
    const digest = post({ kind: 'digest', link: '/ai/wisp/thread/th-1', concernId: null });

    function setup(url: string) {
      window.history.replaceState(null, '', url);
      const router = installAstroClientRouterStandIn();
      const urls: string[] = [];
      const listener = (e: Event) => urls.push((e as HashChangeEvent).newURL ?? '');
      window.addEventListener('hashchange', listener);
      return {
        router,
        urls,
        done: () => {
          router.uninstall();
          window.removeEventListener('hashchange', listener);
          window.history.replaceState(null, '', '/');
        },
      };
    }

    it("a digest's Open fires a real hashchange to #needs-you instead of a silent pushState", async () => {
      const ctx = setup('/wisp');
      try {
        render(<WispPost post={digest} />);
        fireEvent.click(screen.getByTestId('wisp-post-open'));
        await waitFor(() => expect(ctx.urls.some((u) => u.endsWith('/wisp#needs-you'))).toBe(true));
        expect(window.location.hash).toBe('#needs-you');
        expect(ctx.router.intercepted).toHaveLength(0);
      } finally {
        ctx.done();
      }
    });

    it("a digest's review Open fires a real hashchange to #review= on its thread page", async () => {
      const ctx = setup('/ai/wisp/thread/th-1');
      try {
        render(<WispPost post={post({ kind: 'digest', link: '/ai/wisp/thread/th-1#review=c-1,c-2', concernId: null })} />);
        fireEvent.click(screen.getByTestId('wisp-post-open'));
        await waitFor(() => expect(ctx.urls.some((u) => u.endsWith('/ai/wisp/thread/th-1#review=c-1,c-2'))).toBe(true));
        expect(ctx.router.intercepted).toHaveLength(0);
      } finally {
        ctx.done();
      }
    });

    it("a nudge's Open on its own thread page fires a real hashchange to the concern", async () => {
      const ctx = setup('/ai/wisp/thread/th-1');
      try {
        render(<WispPost post={post({})} />);
        fireEvent.click(screen.getByTestId('wisp-post-open'));
        await waitFor(() => expect(ctx.urls.some((u) => u.endsWith('#concern=c-1'))).toBe(true));
        expect(ctx.router.intercepted).toHaveLength(0);
      } finally {
        ctx.done();
      }
    });

    it("a nudge's Open from another page is a real navigation and stays the router's", () => {
      const ctx = setup('/wisp');
      try {
        render(<WispPost post={post({})} />);
        fireEvent.click(screen.getByTestId('wisp-post-open'));
        expect(ctx.router.intercepted).toHaveLength(1);
      } finally {
        ctx.done();
      }
    });

    it('clicking Open again while its hash is already current announces it again (assigning the same hash fires nothing)', () => {
      const ctx = setup('/wisp#needs-you');
      try {
        render(<WispPost post={digest} />);
        fireEvent.click(screen.getByTestId('wisp-post-open'));
        expect(ctx.urls).toHaveLength(1);
        expect(ctx.router.intercepted).toHaveLength(0);
      } finally {
        ctx.done();
      }
    });

    it('a modified click is left alone, so it can open in a new tab', () => {
      const ctx = setup('/wisp#needs-you');
      try {
        render(<WispPost post={digest} />);
        fireEvent.click(screen.getByTestId('wisp-post-open'), { metaKey: true });
        expect(ctx.urls).toHaveLength(0);
        expect(ctx.router.observed[0]?.defaultPrevented).toBe(false);
      } finally {
        ctx.done();
      }
    });
  });

  it.each(['/ai/wisp/thread/th-1', '/ai/wisp/thread/th-1#'])(
    'a plain brief linking to its own bare thread (%s) shows no Open link',
    (link) => {
      render(<WispPost post={post({ kind: 'brief', sections: null, title: 'Brief T', body: 'Brief B', link, concernId: null })} />);
      expect(screen.queryByTestId('wisp-post-open')).toBeNull();
    },
  );

  it('renders a check_in post with the Check-in eyebrow and no Open link', () => {
    render(
      <WispPost
        post={post({
          kind: 'check_in',
          title: 'Check-in due: Verify no msiexec processes remain',
          body: 'Verify no msiexec processes remain on FS-01.',
          link: '/ai/wisp/thread/th-1#checkin=ci-1',
          concernId: null,
        })}
      />,
    );
    const root = screen.getByTestId('wisp-post');
    expect(root.getAttribute('data-kind')).toBe('check_in');
    expect(screen.getByText('Check-in')).toBeTruthy();
    expect(screen.getByTestId('wisp-post-title').textContent).toBe('Check-in due: Verify no msiexec processes remain');
    expect(screen.getByTestId('wisp-post-body').textContent).toBe('Verify no msiexec processes remain on FS-01.');
    // The link points at this same thread; an "Open" link would be a no-op.
    expect(screen.queryByTestId('wisp-post-open')).toBeNull();
  });

  it("a couldn't-look post has its own eyebrow, and never reads as a first look (#11145)", () => {
    render(<WispPost post={post({ kind: 'first_look', variant: 'couldnt_look', title: "I couldn't look yet: 0 of 2 organizations", body: 'Why.', link: '/ai/wisp/thread/th-1', concernId: null })} />);
    const el = screen.getByTestId('wisp-post');
    expect(el.getAttribute('data-kind')).toBe('first_look');
    expect(el.getAttribute('data-variant')).toBe('couldnt_look');
    expect(screen.getByText("Couldn't look yet")).toBeTruthy();
    expect(screen.queryByText('First look')).toBeNull();
    expect(screen.queryByTestId('wisp-post-open')).toBeNull();
  });

  it('renders a first_look post with the First look eyebrow and no Open link (#10402)', () => {
    render(<WispPost post={post({ kind: 'first_look', title: 'First look done: 2 of 2 organizations', body: 'Open concerns: 1 high.', link: '/ai/wisp/thread/th-1', concernId: null })} />);
    expect(screen.getByTestId('wisp-post').getAttribute('data-kind')).toBe('first_look');
    expect(screen.getByText('First look')).toBeTruthy();
    expect(screen.getByTestId('wisp-post-title').textContent).toBe('First look done: 2 of 2 organizations');
    expect(screen.getByTestId('wisp-post-body').textContent).toBe('Open concerns: 1 high.');
    // The link points at this same thread.
    expect(screen.queryByTestId('wisp-post-open')).toBeNull();
  });

  it('renders a nudge_resolved post like a nudge, with the Resolved eyebrow, a check icon and the concern link (#11427)', () => {
    render(<WispPost post={post({ kind: 'nudge_resolved', title: 'Resolved: Disk almost full on FS-01', body: 'Disk almost full on FS-01 — the disk was cleaned; no action needed.' })} />);
    const root = screen.getByTestId('wisp-post');
    expect(root.getAttribute('data-kind')).toBe('nudge_resolved');
    expect(screen.getByText('Resolved')).toBeTruthy();
    expect(screen.getByTestId('wisp-post-resolved-icon')).toBeTruthy();
    expect(screen.getByTestId('wisp-post-title').textContent).toBe('Resolved: Disk almost full on FS-01');
    expect(screen.getByTestId('wisp-post-body').textContent).toBe('Disk almost full on FS-01 — the disk was cleaned; no action needed.');
    expect(screen.getByTestId('wisp-post-open').getAttribute('href')).toBe('/ai/wisp/thread/th-1#concern=c-1');
  });

  it('a plain nudge carries no resolved check icon', () => {
    render(<WispPost post={post({})} />);
    expect(screen.queryByTestId('wisp-post-resolved-icon')).toBeNull();
  });

  it('renders a specialist_result post with the Specialist report heading', () => {
    render(<WispPost post={post({ kind: 'specialist_result', title: 'FS-01 troubleshooting', body: 'Disk cleaned.', link: null, concernId: null })} />);
    expect(screen.getByTestId('wisp-post').getAttribute('data-kind')).toBe('specialist_result');
    expect(screen.getByText('Specialist report')).toBeTruthy();
    expect(screen.getByTestId('wisp-post-title').textContent).toBe('FS-01 troubleshooting');
  });

  it('#11673: a markdown run report renders bold, lists and code, with no literal ** or backticks', () => {
    const body = '**Verdict:** spooler crashes.\n\n- **Memory:** 92% at crash\n- Driver `hpcpp.dll` faulted\n\n**Next step:** collect a dump.';
    render(<WispPost post={post({ kind: 'specialist_result', bodyFormat: 'markdown', body, link: '/ai-agents/runs/r-1', concernId: null })} />);
    const el = screen.getByTestId('wisp-post-body');
    expect(el.textContent).not.toContain('**');
    expect(el.textContent).not.toContain('`');
    expect(el.textContent).toContain('Next step: collect a dump.');
    expect(Array.from(el.querySelectorAll('strong')).map((n) => n.textContent)).toEqual(['Verdict:', 'Memory:', 'Next step:']);
    expect(el.querySelectorAll('li')).toHaveLength(2);
    expect(el.querySelector('code')?.textContent).toBe('hpcpp.dll');
  });

  it('#11673: a markdown body renders no raw HTML and no unsafe link', () => {
    const body = 'See <img src=x onerror="alert(1)"> and [this](javascript:alert(1)) and [docs](https://example.com/a).';
    render(<WispPost post={post({ kind: 'specialist_result', bodyFormat: 'markdown', body, link: null, concernId: null })} />);
    const el = screen.getByTestId('wisp-post-body');
    expect(el.querySelector('img')).toBeNull();
    const links = Array.from(el.querySelectorAll('a'));
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://example.com/a']);
    expect(el.textContent).toContain('this');
  });

  it('#11673: a body without bodyFormat stays literal text (a step outcome, every other post)', () => {
    render(<WispPost post={post({ kind: 'specialist_result', body: 'Approved step ran: **restart** `spooler`', link: null, concernId: null })} />);
    const el = screen.getByTestId('wisp-post-body');
    expect(el.textContent).toBe('Approved step ran: **restart** `spooler`');
    expect(el.querySelector('strong')).toBeNull();
  });

  it.each(['https://evil.example/x', '//evil', 'javascript:alert(1)', null])(
    'renders no link for unsafe link %s',
    (link) => {
      render(<WispPost post={post({ link })} />);
      expect(screen.queryByTestId('wisp-post-open')).toBeNull();
      expect(document.querySelector('a')).toBeNull();
    },
  );

  it('shows the unread dot only when read is false', () => {
    const { unmount } = render(<WispPost post={post({ read: false })} />);
    expect(screen.getByTestId('wisp-post-unread').getAttribute('aria-label')).toBe('Unread');
    expect(screen.getByRole('img', { name: 'Unread' })).toBeTruthy();
    unmount();
    for (const read of [true, null]) {
      const r = render(<WispPost post={post({ read })} />);
      expect(screen.queryByTestId('wisp-post-unread')).toBeNull();
      r.unmount();
    }
  });

  it('shows the unread dot on a brief with sections', () => {
    const { unmount } = render(<WispPost post={post({ kind: 'brief', sections, read: false })} />);
    expect(screen.getByTestId('wisp-post-unread')).toBeTruthy();
    unmount();
    for (const read of [true, null]) {
      const r = render(<WispPost post={post({ kind: 'brief', sections, read })} />);
      expect(screen.queryByTestId('wisp-post-unread')).toBeNull();
      r.unmount();
    }
  });

  it('renders markup in title and body as literal text', () => {
    render(<WispPost post={post({ title: '<b>x</b>', body: '<i>y</i>' })} />);
    const title = screen.getByTestId('wisp-post-title');
    expect(title.textContent).toBe('<b>x</b>');
    expect(title.querySelector('b')).toBeNull();
    expect(screen.getByTestId('wisp-post-body').querySelector('i')).toBeNull();
  });

  it.each([null, ''])('renders no body element for body %j', (body) => {
    render(<WispPost post={post({ body })} />);
    expect(screen.queryByTestId('wisp-post-body')).toBeNull();
  });

  describe('check_in Run now', () => {
    const checkIn = post({ kind: 'check_in', title: 'Check-in due: x', body: null, link: '/ai/wisp/thread/th-1#checkin=ci-1', concernId: null });

    it('tags the post with the check-in id from its link and shows the clock icon', () => {
      render(<WispPost post={checkIn} />);
      const root = screen.getByTestId('wisp-post');
      expect(root.getAttribute('data-check-in-id')).toBe('ci-1');
      expect(screen.getByTestId('wisp-post-check-in-icon')).toBeTruthy();
    });

    it('a check_in post shows Run now only when onRunNow is given, and clicking calls it', () => {
      const { unmount } = render(<WispPost post={checkIn} />);
      expect(screen.queryByTestId('wisp-post-run-now')).toBeNull();
      unmount();
      const onRunNow = vi.fn();
      render(<WispPost post={checkIn} onRunNow={onRunNow} />);
      const button = screen.getByTestId('wisp-post-run-now');
      expect(button.textContent).toBe('Run now');
      fireEvent.click(button);
      expect(onRunNow).toHaveBeenCalledTimes(1);
    });

    it('Run now is disabled while runNowDisabled', () => {
      const onRunNow = vi.fn();
      render(<WispPost post={checkIn} onRunNow={onRunNow} runNowDisabled />);
      const button = screen.getByTestId('wisp-post-run-now') as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
      expect(onRunNow).not.toHaveBeenCalled();
    });

    it('other post kinds never show Run now or a check-in id', () => {
      render(<WispPost post={post({ kind: 'nudge' })} onRunNow={vi.fn()} />);
      expect(screen.queryByTestId('wisp-post-run-now')).toBeNull();
      expect(screen.getByTestId('wisp-post').hasAttribute('data-check-in-id')).toBe(false);
    });
  });
});
