/** The ids and test ids a page had before it moved onto the layout. */
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: () => undefined }) }));
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BreadcrumbItem } from '@/components/layout/Breadcrumbs';
import { RecordPage } from './RecordPage';
import type { RecordHeaderSpec, RecordTabsContent } from './types';

const page = (extra: Partial<RecordTabsContent<object>> = {}, testIds?: RecordHeaderSpec<object>['testIds'], name = 'Nightly', crumbs = [{ label: 'Settings', href: '/settings' }, { label: 'Things', href: '/things' }, { label: name }] as BreadcrumbItem[]) => (
  <RecordPage<object>
    kind="site"
    id="a"
    object="thing"
    home={{ href: '/', label: 'Home' }}
    testId="thing"
    record={{}}
    status="ready"
    breadcrumbs={() => crumbs}
    header={() => ({ title: name, scope: { orgId: null }, actions: [], testIds })}
    tabs={() => [{ id: 'runs', label: 'Runs', icon: null, render: () => <p>runs</p> }]}
    {...extra}
  />
);

beforeEach(() => window.history.replaceState({ index: 0 }, '', '/x'));

describe('tab ids', () => {
  it('without a prefix of its own a page has the ids of the layout', () => {
    render(page());
    expect(screen.getByRole('tab', { name: 'Runs' })).toHaveAttribute('id', 'thing-tab-runs');
  });

  it('take the prefix of the page, on the tab, its panel and its test id', () => {
    render(page({ tabIdPrefix: 'flow-' }));
    const tab = screen.getByTestId('flow-runs');
    expect(tab).toHaveAttribute('id', 'flow-runs');
    expect(tab).toHaveAttribute('aria-controls', 'flow-runs-panel');
    expect(screen.getByRole('tabpanel')).toHaveAttribute('id', 'flow-runs-panel');
  });

  it('an empty prefix is `tab-<id>`', () => {
    render(page({ tabIdPrefix: '' }));
    expect(screen.getByRole('tab', { name: 'Runs' })).toHaveAttribute('id', 'tab-runs');
    expect(screen.getByRole('tabpanel')).toHaveAttribute('id', 'tab-runs-panel');
  });
});

describe('test ids', () => {
  it('the strip has one when the page names it, and no element of its own otherwise', () => {
    const view = render(page());
    const strip = () => screen.getByRole('tablist').parentElement!.parentElement!;
    expect(strip().parentElement).toBe(screen.getByRole('tabpanel').parentElement);
    view.rerender(page({ tabStripTestId: 'flow-tabs' }));
    expect(screen.getByTestId('flow-tabs')).toContainElement(screen.getByRole('tablist'));
    expect(screen.getByTestId('flow-tabs')).not.toContainElement(screen.getByRole('tabpanel'));
  });

  it('the breadcrumb link nearest the record has one when the page names it', () => {
    const view = render(page());
    expect(screen.getByRole('link', { name: 'Things' })).not.toHaveAttribute('data-testid');
    view.rerender(page({}, { breadcrumbLink: 'flow-back' }));
    expect(screen.getByTestId('flow-back')).toBe(screen.getByRole('link', { name: 'Things' }));
    view.rerender(page({}, { breadcrumbLink: 'flow-back' }, 'Weekly'));
    expect(screen.getByTestId('flow-back')).toHaveAttribute('href', '/things');
    expect(screen.getByRole('link', { name: 'Settings' })).not.toHaveAttribute('data-testid');
  });

  it('the breadcrumb link that had it loses it when another one is nearest the record', () => {
    const names = { breadcrumbLink: 'flow-back' };
    const settings = { label: 'Settings', href: '/settings' };
    const view = render(page({}, names, 'Nightly', [settings, { label: 'Nightly' }]));
    expect(screen.getByTestId('flow-back')).toBe(screen.getByRole('link', { name: 'Settings' }));
    view.rerender(page({}, names));
    expect(screen.getByTestId('flow-back')).toBe(screen.getByRole('link', { name: 'Things' }));
  });
});
