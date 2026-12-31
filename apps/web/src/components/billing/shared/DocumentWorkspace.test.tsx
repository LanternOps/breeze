import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { overflowPanelId } from '../../shared/OverflowTabs';
import { DocumentWorkspace } from './DocumentWorkspace';

const TABS = [
  { id: 'editor', label: 'Editor' },
  { id: 'preview', label: 'Preview' },
  { id: 'detail', label: 'Detail' },
];

function renderWs(over: Partial<React.ComponentProps<typeof DocumentWorkspace>> = {}) {
  const onTabChange = vi.fn();
  render(
    <DocumentWorkspace
      idPrefix="doc"
      backHref="/billing/things"
      backLabel="Things"
      title="THING-1"
      tabs={TABS}
      activeTab="editor"
      onTabChange={onTabChange}
      {...over}
    >
      <div data-testid="panel-body">body for {over.activeTab ?? 'editor'}</div>
    </DocumentWorkspace>,
  );
  return { onTabChange };
}

describe('DocumentWorkspace', () => {
  it('renders the title, back link, and a WAI-ARIA tablist with the active tab selected', () => {
    renderWs();
    expect(screen.getByTestId('doc-workspace-title')).toHaveTextContent('THING-1');
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(screen.getByTestId('doc-tab-editor')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('doc-tab-preview')).toHaveAttribute('aria-selected', 'false');
    // Roving tabindex: only the active tab is in the tab order.
    expect(screen.getByTestId('doc-tab-editor')).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('doc-tab-preview')).toHaveAttribute('tabindex', '-1');
  });

  it('renders the status pill and actions slots when provided', () => {
    renderWs({
      statusPill: <span data-testid="doc-status">Draft</span>,
      actions: <button data-testid="doc-action">Do it</button>,
    });
    expect(screen.getByTestId('doc-status')).toBeInTheDocument();
    expect(screen.getByTestId('doc-action')).toBeInTheDocument();
  });

  it('omits hidden tabs from the tablist', () => {
    renderWs({ tabs: [{ id: 'editor', label: 'Editor', hidden: true }, ...TABS.slice(1)], activeTab: 'detail' });
    expect(screen.queryByTestId('doc-tab-editor')).not.toBeInTheDocument();
    expect(screen.getByTestId('doc-tab-preview')).toBeInTheDocument();
  });

  it('moves selection with ArrowRight (roving tabindex) and calls onTabChange', () => {
    const { onTabChange } = renderWs();
    fireEvent.keyDown(screen.getByTestId('doc-tab-editor'), { key: 'ArrowRight' });
    expect(onTabChange).toHaveBeenCalledWith('preview');
  });

  it('jumps to the last tab on End and the first on Home', () => {
    const { onTabChange } = renderWs();
    fireEvent.keyDown(screen.getByTestId('doc-tab-editor'), { key: 'End' });
    expect(onTabChange).toHaveBeenCalledWith('detail');
    fireEvent.keyDown(screen.getByTestId('doc-tab-editor'), { key: 'Home' });
    expect(onTabChange).toHaveBeenCalledWith('editor');
  });

  it('activates a tab on click', () => {
    const { onTabChange } = renderWs();
    fireEvent.click(screen.getByTestId('doc-tab-detail'));
    expect(onTabChange).toHaveBeenCalledWith('detail');
  });

  it('renders the active panel with tabpanel semantics', () => {
    renderWs();
    const panel = screen.getByRole('tabpanel');
    expect(panel).toHaveAttribute('id', overflowPanelId('editor', 'doc-tab-'));
    expect(panel).toHaveAttribute('aria-labelledby', 'doc-tab-editor');
    expect(screen.getByTestId('panel-body')).toBeInTheDocument();
  });

  it('a titleSlot replaces the visible h1 but the document keeps an sr-only one', () => {
    // The slot is an editable input. Wrapping that in an <h1> announces
    // "heading level 1, edit text", which is neither — so the visible heading
    // steps aside and an sr-only h1 preserves the document structure. Losing
    // that leaves the page with no h1 at all.
    renderWs({ titleSlot: <input data-testid="title-input" defaultValue="THING-1" /> });

    expect(screen.getByTestId('title-input')).toBeInTheDocument();
    expect(screen.queryByTestId('doc-workspace-title')).not.toBeInTheDocument();

    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1).toHaveTextContent('THING-1');
    expect(h1).toHaveClass('sr-only');
  });

  it('renders metaSlot inline in the header row, after the title cluster', () => {
    renderWs({
      titleSlot: <input data-testid="title-input" defaultValue="THING-1" />,
      metaSlot: <span data-testid="meta-slot">Customer: Acme</span>,
    });
    const meta = screen.getByTestId('meta-slot');
    const titleInput = screen.getByTestId('title-input');
    // Inline after the title + pill cluster, in the same wrapping flex row —
    // NOT inside the title cluster (where it would squeeze the title) and NOT
    // on a separate dedicated line (the header must stay one row when wide).
    expect(meta.parentElement).toBe(titleInput.parentElement!.parentElement);
    expect(titleInput.parentElement!.compareDocumentPosition(meta))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('keeps the visible h1 when no titleSlot is given', () => {
    renderWs({ metaSlot: <span data-testid="meta-slot">meta</span> });
    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1).toHaveAttribute('data-testid', 'doc-workspace-title');
    expect(h1).not.toHaveClass('sr-only');
  });

  it('gives the title cluster a width floor and lets the pill wrap instead of squeezing it (#4937)', () => {
    // jsdom has no layout engine, so this pins the flex CONTRACT that produces
    // the measured behaviour rather than the measurement itself. The header row
    // is `back link · title · status pill · meta · actions`; with `min-w-0` on
    // the title cluster, flexbox shrank it below its content first — at a
    // 1280px viewport the quote title input measured 102px against 208px of
    // content ("QA Swee…"). A min-width floor makes the cluster's hypothetical
    // main size real, so `flex-wrap` moves the pill (and then the meta slot) to
    // the next line instead of starving the title.
    renderWs({
      titleSlot: <input data-testid="title-input" defaultValue="THING-1" />,
      statusPill: <span data-testid="doc-status">Draft</span>,
      actions: <button data-testid="doc-action">Do it</button>,
    });
    const cluster = screen.getByTestId('title-input').parentElement!;
    expect(cluster.className).toMatch(/\bmin-w-52\b/);
    expect(cluster.className).not.toMatch(/\bmin-w-0\b/);
    expect(cluster.className).toMatch(/\bflex-wrap\b/);
    // The pill stays a sibling of the slot inside the cluster — it is what
    // wraps, so it must not be hoisted out of the wrapping context.
    expect(screen.getByTestId('doc-status').parentElement).toBe(cluster);
    // The wrapping left group needs the same floor, or the outer row (which the
    // actions cluster shares) can still squeeze the whole identity side below
    // the title's floor and overflow it instead of dropping the actions.
    const identitySide = cluster.parentElement!;
    expect(identitySide.className).toMatch(/\bmin-w-52\b/);
    expect(identitySide.className).not.toMatch(/\bmin-w-0\b/);
    expect(identitySide.className).toMatch(/\bflex-wrap\b/);
  });

  it('names the tab strip for a screen reader', () => {
    renderWs();
    expect(screen.getByRole('tablist')).toHaveAccessibleName('Sections of this record');
  });
});
