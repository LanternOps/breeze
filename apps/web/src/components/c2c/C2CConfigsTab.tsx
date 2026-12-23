import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { DateCell } from './c2cCells';
import type { C2CConfig } from './c2cTypes';
import { KeptListRegion } from './KeptListRegion';
import type { KeptList } from './useKeptList';

export function C2CConfigsTab({ configs }: { configs: KeptList<C2CConfig> }): JSX.Element {
  const { t } = useTranslation('common');
  return (
    <KeptListRegion
      list={configs}
      label={t('longTail.c2c.C2CDashboard.tabs.configs')}
      errorTitle={t('longTail.c2c.C2CDashboard.errors.loadConfigs')}
      emptyText={t('longTail.c2c.C2CDashboard.empty.configs')}
      columns={5}
      testId="c2c-configs"
    >
      {(rows, emptyText) => (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/50">
                <th className="px-4 py-3 text-left font-medium">{t('common:labels.name')}</th>
                <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CDashboard.table.scope')}</th>
                <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CDashboard.table.targetUsers')}</th>
                <th className="px-4 py-3 text-left font-medium">{t('common:states.active')}</th>
                <th className="px-4 py-3 text-left font-medium">{t('common:labels.createdAt')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">{emptyText}</td>
                </tr>
              ) : (
                rows.map((cfg) => (
                  <tr key={cfg.id} className="border-b last:border-0 hover:bg-muted/30">
                    <td className="px-4 py-3 font-medium">{cfg.name}</td>
                    <td className="px-4 py-3">{cfg.backupScope}</td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {t('longTail.c2c.C2CDashboard.targetUsersCount', { count: Array.isArray(cfg.targetUsers) ? cfg.targetUsers.length : 0 })}
                    </td>
                    <td className="px-4 py-3">
                      {cfg.isActive
                        ? <span className="text-emerald-600 dark:text-emerald-400">{t('common:labels.yes')}</span>
                        : <span className="text-muted-foreground">{t('common:labels.no')}</span>}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground"><DateCell value={cfg.createdAt} /></td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </KeptListRegion>
  );
}
