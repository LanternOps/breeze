import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Smartphone, Loader2, AlertTriangle, ArrowLeft } from 'lucide-react';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { runAction } from '../../lib/runAction';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion } from '../shared/states';
import { useFocusAfterAction } from '../shared/record/useFocusAfterAction';
import { formatAbsolute, formatRelative } from '../account/relativeTime';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePageItemName } from '../layout/usePageItemName';
import { ReasonDialog } from './ReasonDialog';
import { useDialogAction } from './useDialogAction';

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
}

interface TargetUser {
  id: string;
  name: string;
  email: string;
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'unauthorized' }
  | { kind: 'error'; message: string }
  /** `stale`: the last read failed, and these are the phones of the one before. */
  | { kind: 'ready'; user: TargetUser; devices: MobileDevice[]; stale?: boolean };

interface UserDevicesPageProps {
  userId: string;
}

function platformLabel(p: string | null, unknownLabel: string): string {
  if (!p) return unknownLabel;
  if (p.toLowerCase() === 'ios') return 'iOS';
  if (p.toLowerCase() === 'android') return 'Android';
  return p;
}

function deviceTitle(d: MobileDevice, unknownLabel: string): string {
  if (d.model && d.model.trim().length > 0) return d.model;
  return platformLabel(d.platform, unknownLabel);
}

export default function UserDevicesPage({ userId }: UserDevicesPageProps) {
  const { t } = useTranslation('admin');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const currentUser = useAuthStore((s) => s.user);
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  usePageItemName(state.kind === 'ready' ? state.user.name || state.user.email : undefined);
  /** The phone the open question is about. */
  const [blocking, setBlocking] = useState<MobileDevice | null>(null);
  const { busy, error, run, clearError } = useDialogAction();
  const rootRef = useRef<HTMLDivElement>(null);
  // Block leaves the row with the phone's access.
  const keepFocus = useFocusAfterAction(rootRef);

  const latestRead = useRef(0);

  /** `quiet` keeps the phones on screen meanwhile, and when the read gets no answer. */
  const load = useCallback(async ({ quiet = false } = {}) => {
    const read = ++latestRead.current;
    const isLatest = () => read === latestRead.current;
    const failed = (message: string, status?: number) => {
      // A 404 is an answer: there is nothing to keep.
      setState((prev) => (quiet && status !== 404 && prev.kind === 'ready' ? { ...prev, stale: true } : { kind: 'error', message }));
    };
    if (!userId) {
      setState({ kind: 'error', message: stableT('admin.userDevicesPage.errors.missingUserId') });
      return;
    }
    if (!quiet) setState({ kind: 'loading' });
    try {
      const [devicesRes, userRes] = await Promise.all([
        fetchWithAuth(`/admin/users/${encodeURIComponent(userId)}/mobile-devices`),
        fetchWithAuth(`/users/${encodeURIComponent(userId)}`),
      ]);

      if (!isLatest()) return;
      if (devicesRes.status === 403) {
        setState({ kind: 'unauthorized' });
        return;
      }

      if (!devicesRes.ok) {
        const body = (await devicesRes.json().catch(() => ({}))) as { error?: string };
        if (isLatest()) failed(body.error ?? stableT('admin.userDevicesPage.errors.requestFailed', { status: devicesRes.status }), devicesRes.status);
        return;
      }

      const devicesBody = (await devicesRes.json()) as { devices: MobileDevice[] };

      let user: TargetUser = { id: userId, name: '', email: '' };
      if (userRes.ok) {
        const u = (await userRes.json()) as { id?: string; name?: string; email?: string };
        user = {
          id: u.id ?? userId,
          name: u.name ?? '',
          email: u.email ?? '',
        };
      }

      if (isLatest()) setState({ kind: 'ready', user, devices: devicesBody.devices ?? [] });
    } catch (err) {
      if (isLatest()) failed(err instanceof Error ? err.message : stableT('admin.userDevicesPage.errors.network'));
    }
  }, [userId, stableT]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleBlock = async (device: MobileDevice, name: string, reason: string) => {
    const result = await run(t('admin.userDevicesPage.toast.blockFailed'), (options) => runAction({
      ...options,
      request: () => fetchWithAuth(
        `/admin/users/${encodeURIComponent(userId)}/mobile-devices/${encodeURIComponent(device.id)}/block`,
        { method: 'POST', body: JSON.stringify({ reason }) },
      ),
      errorFallback: t('admin.userDevicesPage.toast.blockFailed'),
      successMessage: t('admin.userDevicesPage.toast.blocked', { name }),
    }));
    if (!result.ok) return;
    setBlocking(null);
    // The server answers with nothing, so the time is this browser's until the read brings the server's.
    const block = { status: 'blocked' as const, blockedAt: new Date().toISOString(), blockedReason: reason };
    setState((prev) => (prev.kind === 'ready'
      ? { ...prev, devices: prev.devices.map((d) => (d.id === device.id ? { ...d, ...block } : d)) }
      : prev));
    await load({ quiet: true });
  };

  if (state.kind === 'loading') {
    return (
      <div className="flex min-h-[40vh] items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" aria-hidden />
      </div>
    );
  }

  if (state.kind === 'unauthorized') {
    return (
      <div className="mx-auto max-w-2xl space-y-3 py-8">
        <h1 className="text-xl font-semibold">{t('admin.userDevicesPage.unauthorized.title')}</h1>
        <p className="text-sm text-muted-foreground">
          {t('admin.userDevicesPage.unauthorized.description')}
        </p>
        <a
          href="/settings/users"
          className="inline-flex h-10 items-center rounded-md border px-4 text-sm font-medium hover:bg-muted"
        >
          <ArrowLeft className="mr-2 h-4 w-4" /> {t('admin.userDevicesPage.backToUsers')}
        </a>
      </div>
    );
  }

  if (state.kind === 'error') {
    return (
      <div
        role="alert"
        className="mx-auto max-w-2xl rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive"
      >
        <p>{state.message}</p>
        <button
          type="button"
          onClick={() => void load()}
          className="mt-3 rounded-md border border-destructive/40 px-3 py-1 text-xs font-medium hover:bg-destructive/5"
        >
          {t('admin.userDevicesPage.retry')}
        </button>
      </div>
    );
  }

  const { user, devices } = state;
  const isSelf = currentUser?.id === user.id;

  return (
    <div ref={rootRef} className="mx-auto w-full max-w-3xl space-y-6 py-6">
      <header className="space-y-3">
        <a
          href="/settings/users"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" /> {t('admin.userDevicesPage.backToUsers')}
        </a>
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">{t('admin.userDevicesPage.title')}</h1>
          <p className="text-sm text-muted-foreground">
            {t('admin.userDevicesPage.description.prefix')}{' '}
            <span className="font-medium text-foreground">{user.name || user.email || user.id}</span>
            {user.email && user.name ? <> ({user.email})</> : null}. {t('admin.userDevicesPage.description.suffix')}
          </p>
        </div>
      </header>

      {isSelf && (
        <div className="flex gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-900 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 flex-none" aria-hidden />
          <p>
            {t('admin.userDevicesPage.selfWarning.prefix')} <strong>{t('admin.userDevicesPage.selfWarning.own')}</strong>{' '}
            {t('admin.userDevicesPage.selfWarning.middle')}{' '}
            <a className="underline" href="/account/devices">
              /account/devices
            </a>{' '}
            {t('admin.userDevicesPage.selfWarning.suffix')}
          </p>
        </div>
      )}

      <StateRegion label={t('admin.userDevicesPage.title')} className="space-y-4">
      {state.stale && (
        <ReadFailed
          variant="warning"
          message={t('common:stateParts.error.refreshFailed')}
          onRetry={() => load({ quiet: true })}
          testId="user-devices-stale"
        />
      )}
      {devices.length === 0 ? (
        <div className="rounded-lg border border-dashed bg-muted/30 p-8 text-center">
          <Smartphone className="mx-auto h-10 w-10 text-muted-foreground/40" aria-hidden />
          <p className="mt-4 text-sm text-muted-foreground">{t('admin.userDevicesPage.empty')}</p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border bg-card">
          <ul className="divide-y">
            {devices.map((device) => {
              const isActive = device.status === 'active';
              const title = deviceTitle(device, t('admin.userDevicesPage.unknownDevice'));
              // Two phones of one model have one title.
              const sameTitle = devices.some((d) => d !== device && deviceTitle(d, t('admin.userDevicesPage.unknownDevice')) === title);
              return (
                <li key={device.id} className="p-4 sm:p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <Smartphone className="h-4 w-4 text-muted-foreground" aria-hidden />
                        <span className="font-medium">{title}</span>
                        {isActive ? (
                          <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                            {t('admin.userDevicesPage.status.active')}
                          </span>
                        ) : (
                          <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                            {t('admin.userDevicesPage.status.blocked')}
                          </span>
                        )}
                      </div>
                      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                        <dt>{t('admin.userDevicesPage.fields.platform')}</dt>
                        <dd>
                          {platformLabel(device.platform, t('admin.userDevicesPage.unknownDevice'))}
                          {device.osVersion ? ` ${device.osVersion}` : ''}
                          {device.appVersion ? ` · ${t('admin.userDevicesPage.fields.appVersion', { version: device.appVersion })}` : ''}
                        </dd>
                        <dt>{t('admin.userDevicesPage.fields.lastActive')}</dt>
                        <dd title={formatAbsolute(device.lastActiveAt)}>
                          {formatRelative(device.lastActiveAt)}
                        </dd>
                        <dt>{t('admin.userDevicesPage.fields.paired')}</dt>
                        <dd title={formatAbsolute(device.createdAt)}>
                          {formatRelative(device.createdAt)}
                        </dd>
                        {!isActive && (
                          <>
                            <dt>{t('admin.userDevicesPage.fields.blocked')}</dt>
                            <dd title={formatAbsolute(device.blockedAt)}>
                              {formatRelative(device.blockedAt)}
                              {device.blockedReason ? ` · ${device.blockedReason}` : ''}
                            </dd>
                          </>
                        )}
                        <dt>{t('admin.userDevicesPage.fields.installId')}</dt>
                        <dd className="font-mono">{device.deviceId}</dd>
                      </dl>
                    </div>
                    {isActive && !isSelf && (
                      <button
                        type="button"
                        onClick={() => {
                          keepFocus();
                          clearError();
                          setBlocking(device);
                        }}
                        aria-label={t('admin.userDevicesPage.blockNamedDevice', { name: sameTitle ? `${title} (${device.deviceId})` : title })}
                        className="inline-flex h-9 items-center justify-center rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive transition hover:bg-destructive/10"
                      >
                        {t('admin.userDevicesPage.blockThisDevice')}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      </StateRegion>

      <p className="text-xs text-muted-foreground">
        <a className="underline" href={`/audit#user=${encodeURIComponent(userId)}`}>
          {t('admin.userDevicesPage.auditLink')}
        </a>{' '}
        {t('admin.userDevicesPage.auditSuffix')}
      </p>

      {blocking && (
        <ReasonDialog
          title={t('admin.userDevicesPage.blockDialog.title')}
          message={
            <>
              {t('admin.userDevicesPage.blockDialog.descriptionPrefix')}{' '}
              <span className="font-medium text-foreground">{deviceTitle(blocking, t('admin.userDevicesPage.unknownDevice'))}</span>{' '}
              {t('admin.userDevicesPage.blockDialog.descriptionMiddle')}{' '}
              <span className="font-medium text-foreground">{user.name || user.email || user.id}</span>.{' '}
              {t('admin.userDevicesPage.blockDialog.descriptionSuffix')}
            </>
          }
          reasonLabel={t('admin.userDevicesPage.blockDialog.reason')}
          placeholder={t('admin.userDevicesPage.blockDialog.reasonPlaceholder')}
          hint={t('admin.userDevicesPage.blockDialog.reasonRequired')}
          maxLength={500}
          confirmLabel={t('admin.userDevicesPage.blockDialog.blockDevice')}
          busy={busy}
          error={error}
          onClose={() => setBlocking(null)}
          onConfirm={(reason) => void handleBlock(blocking, user.name || user.email || t('admin.userDevicesPage.thisUser'), reason)}
          dialogTestId="user-device-block-dialog"
          reasonTestId="user-device-block-reason"
          confirmTestId="user-device-block-confirm"
        />
      )}
    </div>
  );
}
