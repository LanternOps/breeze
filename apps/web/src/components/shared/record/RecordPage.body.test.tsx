/** A record that keeps its own body: the shell's header and states, no tab strip, and the hash left alone. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as shell from './index';
import { RecordPage } from './RecordPage';
import type { RecordContext, RecordStatus } from './types';

vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: () => undefined }) }));

interface Policy { name: string }
let ctx: RecordContext<Policy>;
let headerTab: string | undefined;
const common = {
  kind: 'policy' as const,
  id: 'p1',
  object: 'policy',
  home: { href: '/policies', label: 'Back to policies' },
  testId: 'policy',
  breadcrumbs: () => [],
  header: (p: Policy, c: { activeTab: string | undefined }) => ((headerTab = c.activeTab), { title: p.name, scope: { orgId: null }, actions: [] }),
  body: (p: Policy, c: RecordContext<Policy>) => ((ctx = c), (<div data-testid="rail">{p.name}</div>)),
};

beforeEach(() => window.history.replaceState(null, '', '/x#monitors&from=1'));

describe('RecordPage with a body', () => {
  it("draws the shell's header over the body, without a tab strip or a tab panel, and leaves the hash alone", async () => {
    render(<RecordPage<Policy> {...common} load={async () => ({ name: 'Baseline' })} contentClassName="flex h-full" headerClassName="border-b px-4" />);
    expect(await screen.findByTestId('rail')).toHaveTextContent('Baseline');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Baseline');
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('tabpanel')).toBeNull();
    expect(window.location.hash).toBe('#monitors&from=1');
    expect(screen.getByTestId('rail').parentElement!.className).toBe('flex h-full');
    expect(screen.getByTestId('policy-header').parentElement!.className).toContain('border-b px-4');
    act(() => ctx.setRecord({ name: 'Renamed' }));
    expect(screen.getByTestId('rail')).toHaveTextContent('Renamed');
  });

  it('openTab without a page that takes it says so to the developer, and does not touch the hash', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(<RecordPage<Policy> {...common} load={async () => ({ name: 'Baseline' })} />);
    await screen.findByTestId('rail');
    act(() => ctx.openTab('patches'));
    expect(window.location.hash).toBe('#monitors&from=1');
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('no onTabChange'));
    logged.mockRestore();
  });

  it("has the shell's states, and the page's own selection in the header", async () => {
    const onTabChange = vi.fn();
    const at = (status: RecordStatus, record: Policy | null = null) => (
      <RecordPage<Policy> {...common} record={record} status={status} activeTab="monitors" onTabChange={onTabChange} />
    );
    const view = render(at('loading'));
    expect(screen.getByTestId('policy-loading')).toBeInTheDocument();
    view.rerender(at({ kind: 'forbidden' }));
    expect(screen.getByTestId('policy-forbidden')).toBeInTheDocument();
    expect(screen.queryByTestId('rail')).toBeNull();
    view.rerender(at('ready', { name: 'Baseline' }));
    expect(screen.getByTestId('rail')).toBeInTheDocument();
    expect(headerTab).toBe('monitors');
    act(() => ctx.openTab('patches'));
    expect(onTabChange).toHaveBeenCalledWith('patches');
    expect(window.location.hash).toBe('#monitors&from=1');
  });

  it('a page has tabs or a body, not both', () => {
    // @ts-expect-error both
    const both = <RecordPage<Policy> {...common} tabs={() => []} load={async () => ({ name: '' })} />;
    // @ts-expect-error neither
    const neither = <RecordPage<Policy> {...common} body={undefined} load={async () => ({ name: '' })} />;
    expect([both, neither]).toHaveLength(2);
  });
});

describe('RecordState, for a page that draws around it', () => {
  it('draws loading, the failures and Retry', async () => {
    const onRetry = vi.fn();
    const at = (status: RecordStatus) => (
      <shell.RecordState id="p1" object="policy" home={common.home} testId="policy" status={status} onRetry={onRetry} />
    );
    const view = render(at('loading'));
    expect(screen.getByTestId('policy-loading')).toHaveAttribute('aria-busy', 'true');
    view.rerender(at({ kind: 'notFound' }));
    expect(screen.getByTestId('policy-not-found')).toBeInTheDocument();
    view.rerender(at({ kind: 'timeout' }));
    fireEvent.click(screen.getByTestId('policy-error-action'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe('notFoundDetail', () => {
  const missing = { ...common, load: () => Promise.reject({ kind: 'notFound' }) };

  it('a card takes the place of the whole state (a suspended organization)', async () => {
    const card = <section data-testid="org-record-lifecycle"><h1>Acme Dental</h1></section>;
    render(<RecordPage<Policy> {...missing} notFoundDetail={async () => ({ card })} />);
    expect(await screen.findByTestId('org-record-lifecycle')).toHaveTextContent('Acme Dental');
    expect(screen.queryByTestId('policy-not-found')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Back to policies' })).toBeNull();
  });

  it('a plain answer still goes inside the state, and is not mistaken for a card', async () => {
    render(<RecordPage<Policy> {...missing} notFoundDetail={async () => ['It was ', <b key="b">archived</b>]} />);
    await waitFor(() => expect(screen.getByTestId('policy-not-found')).toHaveTextContent('It was archived'));
  });
});
