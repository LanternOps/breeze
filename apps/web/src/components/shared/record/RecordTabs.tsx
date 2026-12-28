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

/** The tab strip and the selected tab's panel. No other panel is mounted: what must survive a switch lives in the page. */
export function RecordTabs<T>({ tabs, activeTab, onTabChange, record, ctx, label, testIdPrefix, stripTestId }: RecordTabsProps<T>): JSX.Element | null {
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
  return (
    <>
      {stripTestId ? <div data-testid={stripTestId}>{strip}</div> : strip}
      <div
        // A new panel for each tab: two tabs that draw the same component do not share its state.
        key={active.id}
        role="tabpanel"
        id={overflowPanelId(active.id, testIdPrefix)}
        aria-labelledby={overflowTabId(active.id, testIdPrefix)}
        tabIndex={-1}
      >
        {active.render(record, ctx)}
      </div>
    </>
  );
}
