import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Concern } from '@breeze/shared';

const h = vi.hoisted(() => ({ panelProps: null as null | Record<string, unknown> }));
vi.mock('../ai/WispConcernsPanel', () => ({
  WispConcernsPanel: (props: Record<string, unknown>) => {
    h.panelProps = props;
    return <div data-testid="wisp-concerns-mock" />;
  },
}));

import WispNeedsYou from './WispNeedsYou';

const concern = (id: string, status: Concern['status'], approvalIntentId: string | null = null) =>
  ({ id, status, severity: 'high', approvalIntentId }) as unknown as Concern;

describe('WispNeedsYou (W08 Task 9)', () => {
  beforeEach(() => { h.panelProps = null; });

  it('heads the section with the live count and the approvals waiting, from the home payload first', () => {
    render(<WispNeedsYou grantId="g-1" threadId="th-1" initial={[concern('a', 'open', 'ai-1'), concern('b', 'snoozed')]} />);
    expect(screen.getByRole('heading', { name: 'Needs your attention' })).toBeInTheDocument();
    expect(screen.getByTestId('wisp-needs-you-count')).toHaveTextContent('2 items');
    expect(screen.getByTestId('wisp-needs-you-approvals')).toHaveTextContent('1 waiting for your approval');
  });

  it('reuses the grant-wide concern panel (cross-org, untitled) and follows its loads', () => {
    render(<WispNeedsYou grantId="g-1" threadId="th-1" initial={[concern('a', 'open', 'ai-1')]} />);
    expect(h.panelProps).toMatchObject({ grantId: 'g-1', threadId: 'th-1', crossOrg: true, title: '' });
    // The user dismissed the approval elsewhere and the panel reloaded; a resolved row
    // (shown under "show all") does not count.
    act(() => (h.panelProps?.onLoaded as (c: Concern[]) => void)([concern('b', 'open'), concern('c', 'resolved')]));
    expect(screen.getByTestId('wisp-needs-you-count')).toHaveTextContent('1 item');
    expect(screen.queryByTestId('wisp-needs-you-approvals')).toBeNull();
  });

  it('passes refreshKey through so the host can reload the concerns (#10104)', () => {
    render(<WispNeedsYou grantId="g-1" threadId="th-1" initial={[]} refreshKey={4} />);
    expect(h.panelProps).toMatchObject({ refreshKey: 4 });
  });

  describe("a digest's Open (#review=<ids>, #12956)", () => {
    afterEach(() => { window.history.replaceState(null, '', '/'); });

    it('hands the panel the concerns the review names', () => {
      window.history.replaceState(null, '', '/ai/wisp/thread/th-1#review=c-1,c-2');
      render(<WispNeedsYou grantId="g-1" threadId="th-1" initial={[]} />);
      expect(h.panelProps?.reviewConcernIds).toEqual(['c-1', 'c-2']);
    });

    it('follows the hash: a new review replaces it, any other hash ends it', () => {
      render(<WispNeedsYou grantId="g-1" threadId="th-1" initial={[]} />);
      expect(h.panelProps?.reviewConcernIds ?? null).toBeNull();
      act(() => { window.location.hash = '#review=c-3'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
      expect(h.panelProps?.reviewConcernIds).toEqual(['c-3']);
      act(() => { window.location.hash = '#needs-you'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
      expect(h.panelProps?.reviewConcernIds ?? null).toBeNull();
    });

    it('a malformed review hash names nothing', () => {
      window.history.replaceState(null, '', '/ai/wisp/thread/th-1#review=%3Cimg%3E');
      render(<WispNeedsYou grantId="g-1" threadId="th-1" initial={[]} />);
      expect(h.panelProps?.reviewConcernIds ?? null).toBeNull();
    });
  });

  it('shows no count chip when nothing is waiting', () => {
    render(<WispNeedsYou grantId="g-1" threadId="th-1" initial={[]} />);
    expect(screen.queryByTestId('wisp-needs-you-count')).toBeNull();
  });
});
