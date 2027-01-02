import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../OverflowTabs';
import type { RecordContext, RecordTab } from './types';

export interface RecordTabsProps<T> {
  /** The tabs the viewer has (`permittedTabs`). */
  tabs: readonly RecordTab<T>[];
  activeTab: string | undefined;
  onTabChange(id: string): void;
  record: T;
  ctx: RecordContext<T>;
  /** Accessible name of the strip. */
  label?: string;
  /** Prefix of the tabs' ids and test ids. */
  testIdPrefix: string;
  /** Test id around the strip, "More" included and the panel not. */
  stripTestId?: string;
}

/** The tab strip and its panels. */
export function RecordTabs<T>({ record, ctx, ...strip }: RecordTabsProps<T>): JSX.Element {
  return (
    <>
      <RecordTabStrip {...strip} />
      <RecordTabPanels {...strip} record={record} ctx={ctx} />
    </>
  );
}

export function RecordTabStrip<T>({
  tabs,
  activeTab,
  onTabChange,
  label,
  testIdPrefix,
  stripTestId,
}: Omit<RecordTabsProps<T>, 'record' | 'ctx'>): JSX.Element | null {
  const { t } = useTranslation('common');
  const active = tabs.find((tab) => tab.id === activeTab);
  if (!active) return null;
  const strip = (
    <OverflowTabs
      tabs={[...tabs]}
      activeTab={active.id}
      onTabChange={onTabChange}
      ariaLabel={label ?? t('recordPage.tabsLabel')}
      testIdPrefix={testIdPrefix}
      mobileMode="scroll"
    />
  );
  return stripTestId ? <div data-testid={stripTestId}>{strip}</div> : strip;
}

/** The selected tab's panel, and hidden those that stay mounted. What must survive a switch in any other tab lives in the page. */
export function RecordTabPanels<T>({
  tabs,
  activeTab,
  record,
  ctx,
  testIdPrefix,
}: Pick<RecordTabsProps<T>, 'tabs' | 'activeTab' | 'record' | 'ctx' | 'testIdPrefix'>): JSX.Element | null {
  if (!tabs.some((tab) => tab.id === activeTab)) return null;
  return (
    <>
      {tabs
        .filter((tab) => tab.id === activeTab || tab.keepMounted)
        .map((tab) => (
          <div
            // A new panel for each tab: two tabs that draw the same component do not share its state.
            key={tab.id}
            role="tabpanel"
            id={overflowPanelId(tab.id, testIdPrefix)}
            aria-labelledby={overflowTabId(tab.id, testIdPrefix)}
            tabIndex={-1}
            hidden={tab.id !== activeTab}
          >
            {tab.render(record, ctx)}
          </div>
        ))}
    </>
  );
}
