import { useTranslation } from 'react-i18next';

import '@/lib/i18n';
import { usePermissions } from '@/lib/permissions';
import AccessDenied from '@/components/shared/AccessDenied';
import { PageHeader } from '@/components/shared/PageHeader';
import { PermissionsRegion } from '@/components/shared/states/PermissionsRegion';
import { useMayQuickSupport } from './remoteAccess';

/**
 * The ways into remote access, each for those who can open it: a terminal,
 * files and the sessions are of a device, Quick Support is of the partner.
 */
export default function RemoteAccessPage() {
  const { t } = useTranslation('remote');
  const { permissions, can } = usePermissions();
  const mayOpenDevices = can('remote', 'access') && can('devices', 'read');
  const mayQuickSupport = useMayQuickSupport();

  return (
    <div className="space-y-6">
      <PageHeader title={t('remoteAccessPage.title')} description={t('remoteAccessPage.subtitle')} />

      <PermissionsRegion label={t('remoteAccessPage.title')} pending={!mayOpenDevices && mayQuickSupport === undefined} layout="cards" testId="remote-access">
      {permissions && !mayOpenDevices && mayQuickSupport === false && <AccessDenied testId="remote-access-denied" />}

      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        {mayOpenDevices && <>
        <a href="/remote/terminal" className="rounded-lg border bg-card p-6 transition-colors hover:bg-muted/50">
          <div className="flex items-center gap-4">
            <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect width="18" height="18" x="3" y="4" rx="2" ry="2" />
                <line x1="2" x2="22" y1="20" y2="20" />
              </svg>
            </div>
            <div>
              <h3 className="font-semibold">{t('remoteAccessPage.terminal.title')}</h3>
              <p className="text-sm text-muted-foreground">{t('remoteAccessPage.terminal.description')}</p>
            </div>
          </div>
        </a>

        <a href="/remote/files" className="rounded-lg border bg-card p-6 transition-colors hover:bg-muted/50">
          <div className="flex items-center gap-4">
            <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
                <path d="M14 2v4a2 2 0 0 0 2 2h4" />
              </svg>
            </div>
            <div>
              <h3 className="font-semibold">{t('remoteAccessPage.files.title')}</h3>
              <p className="text-sm text-muted-foreground">{t('remoteAccessPage.files.description')}</p>
            </div>
          </div>
        </a>

        <a href="/remote/sessions" className="rounded-lg border bg-card p-6 transition-colors hover:bg-muted/50">
          <div className="flex items-center gap-4">
            <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 20v-6M6 20V10M18 20V4" />
              </svg>
            </div>
            <div>
              <h3 className="font-semibold">{t('remoteAccessPage.sessions.title')}</h3>
              <p className="text-sm text-muted-foreground">{t('remoteAccessPage.sessions.description')}</p>
            </div>
          </div>
        </a>
        </>}

        {mayQuickSupport && <a href="/remote/quick-support" data-testid="remote-quick-support-card" className="rounded-lg border bg-card p-6 transition-colors hover:bg-muted/50">
          <div className="flex items-center gap-4">
            <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3" />
              </svg>
            </div>
            <div>
              <h3 className="font-semibold">{t('remoteAccessPage.quickSupport.title')}</h3>
              <p className="text-sm text-muted-foreground">{t('remoteAccessPage.quickSupport.description')}</p>
            </div>
          </div>
        </a>}
      </div>
      </PermissionsRegion>
    </div>
  );
}
