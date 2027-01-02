/**
 * The little panels that open under a button, each in a window: a press into a page
 * in a frame (Help) closes them, Escape closes only the panel, and the focus goes
 * back to the button.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => false }));

import { AuditCorrectionMark } from '../audit/AuditCorrectionMark';
import CatalogItemPicker from '../catalog/CatalogItemPicker';
import InlineEntityPicker from '../configurationPolicies/featureTabs/InlineEntityPicker';
import { PatchDevicesPopover } from '../patches/PatchDevicesPopover';
import { VariableMenu } from '../scripts/TenantVariableMenu';
import AccessPicker from '../settings/AccessPicker';
import TopologySiteNotes from '../topology/TopologySiteNotes';
import { ActionMenu } from './ActionMenu';
import { Dialog } from './Dialog';
import { FactPopover } from './FactPopover';
import HelpTooltip from './HelpTooltip';
import { ColumnChooser } from './list/ColumnChooser';
import { OverflowTabs } from './OverflowTabs';

const none = () => {};
const product = { id: 'i1', name: 'Dock', itemType: 'hardware', isActive: true, isBundle: false, sku: null, prices: [] };

interface Case { panel: ReactNode; button: () => HTMLElement; shown: () => unknown }
const byId = (id: string) => () => screen.getByTestId(id);
const text = (words: string | RegExp) => () => screen.queryByText(words);
const cases: Record<string, Case> = {
  AuditCorrectionMark: {
    panel: <AuditCorrectionMark outcome="unknown" sentence="Nobody knows." />,
    button: byId('audit-correction-mark'), shown: () => screen.queryByTestId('audit-correction-popover'),
  },
  VariableMenu: {
    panel: <VariableMenu groups={[{ id: 'g', rows: [{ id: 'r', label: 'Row', detail: 'd' }] }]} onSelect={none} trigger="Variables" triggerTitle="Variables" />,
    button: () => screen.getByTitle('Variables'), shown: text('Row'),
  },
  AccessPicker: {
    panel: <AccessPicker idPrefix="p" options={[{ id: 'a', name: 'Acme' }]} selectedIds={[]} onChange={none} searchPlaceholder="Search" emptyLabel="None" noMatchLabel="No match" removeLabel={(name) => name} />,
    button: byId('p-search'), shown: text('Acme'),
  },
  PatchDevicesPopover: {
    panel: <PatchDevicesPopover patchId="p1" patchTitle="Edge" count={1} loadDevices={async () => ({ devices: [], total: 0 })} />,
    button: byId('patch-row-p1-devices'), shown: () => screen.queryByTestId('patch-devices-popover'),
  },
  InlineEntityPicker: {
    panel: <InlineEntityPicker testId="pick" label="Script" items={[{ id: 'a', name: 'Alpha' }]} value="" onChange={none} />,
    button: byId('pick'), shown: text('Alpha'),
  },
  CatalogItemPicker: {
    panel: <CatalogItemPicker items={[product as never]} onSelect={none} currencyCode="EUR" />,
    button: byId('catalog-picker-input'), shown: () => screen.queryByTestId('catalog-picker-list'),
  },
  FactPopover: {
    panel: <FactPopover testId="fact" icon={<span />} panel="More">Fact</FactPopover>,
    button: byId('fact'), shown: () => screen.queryByTestId('fact-panel'),
  },
  HelpTooltip: {
    panel: <HelpTooltip text="Explained" ariaLabel="About it" />,
    button: () => screen.getByRole('button', { name: 'About it' }), shown: () => screen.queryByRole('tooltip'),
  },
  OverflowTabs: {
    panel: <OverflowTabs tabs={[{ id: 'a', label: 'A', icon: null }, { id: 'b', label: 'Second', icon: null, secondary: true }]} activeTab="a" onTabChange={none} testIdPrefix="t-" />,
    button: byId('t-more'), shown: () => screen.queryByRole('menu'),
  },
  ActionMenu: {
    panel: <ActionMenu label="More" items={[{ id: 'x', label: 'Rename', onSelect: none }]} testId="menu" />,
    button: byId('menu'), shown: () => screen.queryByRole('menu'),
  },
  ColumnChooser: {
    panel: <ColumnChooser items={[{ id: 'c', label: 'Name' }]} visibleIds={new Set(['c'])} onToggle={none} onMove={none} onReset={none} />,
    button: byId('column-chooser-trigger'), shown: text('Name'),
  },
  TopologySiteNotes: {
    panel: <TopologySiteNotes notes={[<li key="n">A note</li>]} />,
    button: byId('topology-site-notes'), shown: () => (screen.getByTestId('topology-site-notes-panel').hidden ? null : true),
  },
};

beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
afterEach(() => { vi.useRealTimers(); });

describe.each(Object.entries(cases))('%s', (_name, { panel, button, shown }) => {
  const onClose = vi.fn();
  const openIt = async () => {
    onClose.mockClear();
    render(<><Dialog open onClose={onClose} title="Window">{panel}</Dialog><iframe title="help" /></>);
    await act(async () => { vi.advanceTimersByTime(50); });
    act(() => button().focus());
    // Focus alone shows some of them.
    if (!shown()) await act(async () => { fireEvent.click(button()); });
    expect(shown()).toBeTruthy();
  };

  it('closes on a press into a page in a frame', async () => {
    await openIt();
    // Only what the window hears, without the blur of the button: a press that came after one on plain text.
    const active = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(screen.getByTitle('help'));
    act(() => { window.dispatchEvent(new Event('blur')); vi.advanceTimersByTime(10); });
    active.mockRestore();
    expect(shown()).toBeFalsy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes alone on Escape, and the focus is on its button', async () => {
    await openIt();
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Escape' }); });
    expect(shown()).toBeFalsy();
    expect(onClose).not.toHaveBeenCalled();
    expect(button()).toHaveFocus();
  });
});
