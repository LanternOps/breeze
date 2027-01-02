import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Drawer } from '../Drawer';

/** The phone's place for the controls the bar has no room for: Add filter, Groups, Advanced, and the page's own where it says so. */
export function FilterDrawer({ open, onClose, testId, children }: { open: boolean; onClose(): void; testId: string; children: ReactNode }) {
  const { t } = useTranslation('common');
  return (
    <Drawer open={open} onClose={onClose} title={t('filterBar.filters')} dataTestId={testId}>
      <div className="flex-1 space-y-4 overflow-y-auto p-4">{children}</div>
    </Drawer>
  );
}
