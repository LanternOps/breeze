import { useState } from 'react';
import { Smartphone, ArrowLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { ActionError, handleActionError, mayHaveHappened, runAction } from '../../lib/runAction';
import { EmptyState } from '../shared/EmptyState';
import { PageHeader } from '../shared/PageHeader';
import { LoadingState, MissingValue, ReadRegion, readBody, useRead } from '../shared/states';
import { useTakenOut } from '../settings/useTakenOut';
import AccountSubNav from './AccountSubNav';
import { RevokeAccessDialog } from './RevokeAccessDialog';
import { formatAbsolute, formatRelative } from './relativeTime';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

interface MobileDevice {
  id: string;
  deviceId: string;
  platform: string | null;
  model: string | null;
  osVersion: string | null;
  appVersion: string | null;
  lastActiveAt: string | null;
  status: 'active' | 'blocked';
  blockedAt: string | null;
  blockedReason: string | null;
  createdAt: string;
  isCurrent: boolean;
}

const PLATFORM_NAMES: Record<string, string> = { ios: 'iOS', android: 'Android' };
const platformName = (platform: string | null) => platform && (PLATFORM_NAMES[platform.toLowerCase()] ?? platform);

export default function MobileDevicesPage() {
  const { t } = useTranslation('common');
  /** The phone the question was opened for: it stays the same when the list is read again. */
  const [question, setQuestion] = useState<MobileDevice | null>(null);
  const [revoking, setRevoking] = useState(false);
  const read = useRead<MobileDevice[]>(
    '/me/mobile-devices',
    async (url) => (await readBody<{ devices?: MobileDevice[] }>(await fetchWithAuth(url))).devices ?? [],
    { keepOnFailure: (rows) => rows.length > 0 },
  );

  const { takeOut, isTakenOut } = useTakenOut(read);
  const listed = (read.data ?? []).filter((device) => !isTakenOut(device.id));

  const titleOf = (device: MobileDevice) =>
    device.model?.trim() || platformName(device.platform) || t('account.devices.unknownDevice');

  const revoke = async (reason: string | undefined) => {
    if (!question) return;
    const device = question;
    setRevoking(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/me/mobile-devices/${encodeURIComponent(device.id)}/block`, {
          method: 'POST',
          body: JSON.stringify({ reason }),
        }),
        successMessage: t('account.devices.revokedToast', { device: titleOf(device) }),
        errorFallback: t('account.errors.revoke'),
        onUnauthorized: handleSessionExpired,
      });
      takeOut(device.id);
      setQuestion(null);
      read.reload();
    } catch (err) {
      handleActionError(err, t('account.errors.revoke'));
      // Gone or revoked meanwhile: there is nothing left to ask.
      const settled = err instanceof ActionError && (err.status === 404 || err.status === 409);
      if (settled) {
        takeOut(device.id);
        setQuestion(null);
      }
      if (settled || mayHaveHappened(err)) read.reload();
    } finally {
      setRevoking(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-8">
      <div className="space-y-2">
        <a
          href="/"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('account.returnDashboard')}
        </a>
        <PageHeader title={t('account.devices.title')} description={t('account.devices.description')} />
      </div>

      <AccountSubNav current="devices" />

      <ReadRegion
        read={read}
        label={t('account.devices.title')}
        errorTitle={t('account.devices.loadFailed')}
        layout="rows"
        testId="account-devices"
      >
        {(devices) => (devices.length === 0 ? (
          <EmptyState
            icon={<Smartphone className="h-7 w-7" />}
            headingLevel={2}
            title={t('account.devices.empty')}
            description={t('account.devices.emptyDescription')}
          />
        ) : listed.length === 0 ? (
          // The last one was just revoked: what is left is known once the list was read again.
          read.loading && <LoadingState layout="rows" label={t('account.devices.title')} testId="account-devices-rereading" />
        ) : (
        <div className="overflow-hidden rounded-lg border bg-card">
          <ul className="divide-y">
            {listed.map((device) => {
              const isActive = device.status === 'active';
              return (
                <li key={device.id} className="p-4 sm:p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <Smartphone className="h-4 w-4 text-muted-foreground" aria-hidden />
                        <span className="font-medium">{titleOf(device)}</span>
                        {device.isCurrent && (
                          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                            {t('account.devices.thisDevice')}
                          </span>
                        )}
                        {isActive ? (
                          <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                            {t('states.active')}
                          </span>
                        ) : (
                          <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                            {t('account.devices.blocked')}
                          </span>
                        )}
                      </div>
                      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                        <dt>{t('account.devices.platform')}</dt>
                        <dd>
                          {platformName(device.platform) ?? <MissingValue reason="notReported" />}
                          {device.osVersion ? ` ${device.osVersion}` : ''}
                          {device.appVersion ? ` · ${t('account.devices.appVersion', { version: device.appVersion })}` : ''}
                        </dd>
                        <dt>{t('account.devices.lastActive')}</dt>
                        <dd title={formatAbsolute(device.lastActiveAt)}>
                          {formatRelative(device.lastActiveAt)}
                        </dd>
                        {!isActive && (
                          <>
                            <dt>{t('account.devices.blocked')}</dt>
                            <dd title={formatAbsolute(device.blockedAt)}>
                              {formatRelative(device.blockedAt)}
                              {device.blockedReason ? ` · ${device.blockedReason}` : ''}
                            </dd>
                          </>
                        )}
                      </dl>
                    </div>
                    {isActive && (
                      <button
                        type="button"
                        onClick={() => setQuestion(device)}
                        disabled={device.isCurrent}
                        title={device.isCurrent ? t('account.devices.revokeElsewhere') : undefined}
                        className="inline-flex h-9 items-center justify-center rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive transition hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {t('account.revoke')}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
        ))}
      </ReadRegion>

      {question && (
        <RevokeAccessDialog
          key={question.id}
          title={t('account.devices.revokeTitle', { device: titleOf(question) })}
          description={t('account.devices.revokeDescription')}
          lastOne={!listed.some((d) => d.status === 'active' && d.id !== question.id)
            ? { title: t('account.devices.onlyDeviceTitle'), description: t('account.devices.onlyDeviceDescription') }
            : undefined}
          reasonPlaceholder={t('account.devices.reasonPlaceholder')}
          confirmLabel={t('account.devices.revokeAction')}
          busy={revoking}
          onClose={() => setQuestion(null)}
          onConfirm={(reason) => void revoke(reason)}
        />
      )}
    </div>
  );
}
