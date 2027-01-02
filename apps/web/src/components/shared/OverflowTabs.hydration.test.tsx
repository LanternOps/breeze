import '@/lib/i18n';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hydrateFromServer } from '@/__tests__/hydrateFromServer';
import { OverflowTabs, type OverflowTab } from './OverflowTabs';
import { RecordTabs } from './record/RecordTabs';
import type { RecordContext, RecordTab } from './record/types';

// The strip after a page load: the server drew it hidden and in its wide form.
// React keeps an attribute the server wrote when the first browser render asks
// for another one, so a strip that asked for its phone form at once stayed hidden.

const originalMatchMedia = window.matchMedia;
const originalScrollIntoView = Element.prototype.scrollIntoView;
let page: Awaited<ReturnType<typeof hydrateFromServer>> | undefined;
let scrolled: string[];

beforeEach(() => {
  scrolled = [];
  Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this.id); };
});
afterEach(() => {
  page?.unmount();
  page = undefined;
  window.matchMedia = originalMatchMedia;
  Element.prototype.scrollIntoView = originalScrollIntoView;
  vi.restoreAllMocks();
});

const TABS: OverflowTab[] = [
  { id: 'assets', label: 'Assets', icon: null },
  { id: 'templates', label: 'SNMP Templates', icon: null },
  { id: 'results', label: 'Results', icon: null },
];
const strip = (
  <OverflowTabs tabs={TABS} activeTab="results" onTabChange={() => {}} testIdPrefix="t-" mobileMode="scroll" />
);

const RECORD_TABS: RecordTab<object>[] = ['overview', 'devices', 'details'].map((id) => ({
  id, label: id, icon: null, render: () => <p>{id}</p>,
}));
const record = (
  <RecordTabs<object>
    tabs={RECORD_TABS} activeTab="details" onTabChange={() => {}} record={{}}
    ctx={{} as RecordContext<object>} testIdPrefix="t-"
  />
);

const tablist = () => page!.container.querySelector('[role="tablist"]')!;

describe.each([
  ['OverflowTabs', strip, 't-results'],
  ['RecordTabs', record, 't-details'],
])('%s after a reload', (_name, ui, activeId) => {
  it('phone: the strip is visible, scrolls, and has the active tab in view', async () => {
    page = await hydrateFromServer(ui, 390);
    expect(page.serverHtml).toContain('invisible');
    expect(tablist().closest('.invisible')).toBeNull();
    expect(tablist()).toHaveClass('overflow-x-auto', 'snap-x');
    expect(tablist().querySelectorAll('[role="tab"]')).toHaveLength(3);
    for (const tab of tablist().querySelectorAll('[role="tab"]')) expect(tab).toHaveClass('shrink-0');
    // The strip moves itself. `scrollIntoView` would move the page too, away from the place that Back came to.
    expect(scrolled).toEqual([]);
  });

  it.each([390, 820, 1440])('%i px: the first render asks for what the server drew', async (width) => {
    page = await hydrateFromServer(ui, width);
    expect(page.mismatches).toEqual([]);
    expect(page.onRecoverableError).not.toHaveBeenCalled();
  });

  it.each([820, 1440])('%i px: the strip is visible and does not scroll', async (width) => {
    page = await hydrateFromServer(ui, width);
    expect(tablist().closest('.invisible')).toBeNull();
    expect(tablist()).not.toHaveClass('overflow-x-auto');
    expect(scrolled).toEqual([]);
  });
});
