import { useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Search } from 'lucide-react';
import '@/lib/i18n';
import { asList } from '@/lib/asList';
import { navigateTo } from '@/lib/navigation';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { deployDevicesPath } from '@/lib/selectionHandoff';
import { ActionError, runAction } from '@/lib/runAction';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { Dialog } from '../shared/Dialog';
import { ListPager } from '../shared/list/ListPager';
import { ErrorState, LoadErrorState, LoadingState, NoMatchState, StateRegion } from '../shared/states';
import { readBody, useRead } from '../shared/states/useRead';
import { showToast } from '../shared/Toast';
import { deploymentHash } from './deploymentLinks';
import { extractDeployFailure, parseDeploymentResult, type DeploymentResult } from './deploymentWizard/deploymentResult';
import { deployableOn, readCatalog, readPackageOptions, totalOf, type SoftwareOption } from './deploymentWizard/packageOptions';
import { PACKAGE_PAGE_SIZE, usePackagePage } from './deploymentWizard/usePackagePage';

export interface DeployToDeviceDialogProps {
  device: { id: string; os: string; orgId?: string };
  /** What the page calls the device. */
  deviceName: string;
  onClose: () => void;
  /** The deployment was created. */
  onDeployed?: () => void;
}

/**
 * Deploys one package to one device without leaving the page (#13494): the
 * wizard's request with its defaults, a start at once. Everything else is in
 * the wizard, one link away.
 */
export default function DeployToDeviceDialog({ device, deviceName, onClose, onDeployed }: DeployToDeviceDialogProps) {
  const { t } = useTranslation(['devices', 'policies', 'common']);
  const uid = useId();
  // The header may stand on another organization than the device's.
  const orgId = device.orgId || undefined;
  const [query, setQuery] = useState('');
  // The package itself, not its id: it stays chosen when a search or another page no longer shows it.
  const [chosen, setChosen] = useState<SoftwareOption | null>(null);
  const [sending, setSending] = useState(false);
  // A ref too: it holds from the first press, before anything is redrawn.
  const sendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const first = useRead('/software/catalog', async (url, signal) => {
    const payload = await readBody<unknown>(await readCatalog(url, orgId, signal));
    const rows: unknown = asList(payload, 'catalog');
    return { items: await readPackageOptions(Array.isArray(rows) ? rows : [], orgId), total: totalOf(payload) };
  });
  const packagePage = usePackagePage(query, first.data?.total ?? null, orgId);
  const read = packagePage.read ?? first;
  const needle = query.trim().toLowerCase();
  // What the server matched is shown as it is; the page already read is searched here.
  const found = (read.data?.items ?? []).filter(
    (item) => packagePage.read || !needle || item.name.toLowerCase().includes(needle) || item.vendor.toLowerCase().includes(needle),
  );
  const offered = found.flatMap((item) => {
    const install = deployableOn(item, device.os);
    return install ? [{ item, install }] : [];
  });
  const hidden = found.filter((item) => !item.readFailed).length - offered.length;
  const unread = found.some((item) => item.readFailed);
  const install = chosen ? deployableOn(chosen, device.os) : null;
  const pages = packagePage.total !== null && (packagePage.total > PACKAGE_PAGE_SIZE || packagePage.page > 1);

  const close = () => {
    if (!sendingRef.current) onClose();
  };

  const deploy = async (event: FormEvent) => {
    event.preventDefault();
    if (sendingRef.current || !chosen || !install) return;
    sendingRef.current = true;
    setSending(true);
    setError(null);
    try {
      const result = await runAction<DeploymentResult>({
        request: () =>
          fetchWithAuth('/software/deployments', {
            method: 'POST',
            orgIdOverride: orgId,
            body: JSON.stringify({
              name: `${chosen.name} ${'version' in install ? install.version.version : 'latest'}`,
              ...('version' in install
                ? { softwareVersionId: install.version.id }
                : { catalogId: chosen.id, versionMode: 'latest' }),
              deploymentType: 'install',
              targetType: 'devices',
              targetIds: [device.id],
              scheduleType: 'immediate',
            }),
          }),
        errorFallback: t('policies:software.deploymentWizard.deploymentFailed'),
        parseSuccess: parseDeploymentResult,
      });
      // A built-in security package can be refused with a 200 and status "failed".
      const failure = extractDeployFailure(result);
      if (failure) {
        setError(failure);
        showToast({ type: 'error', message: failure });
        return;
      }
      const deploymentId = result.id;
      showToast({
        type: 'success',
        message: t('devices:deployToDevice.started', { name: chosen.name, hostname: deviceName }),
        duration: 10_000,
        ...(deploymentId
          ? {
              action: {
                label: t('policies:software.deploymentWizard.viewDeployment'),
                onClick: () => void navigateTo(`/software${deploymentHash({ deploymentId, orgId })}`),
              },
            }
          : {}),
      });
      if (result.warnings.length > 0) {
        showToast({
          type: 'warning',
          message: t('policies:software.deploymentWizard.savedWithNotes', { notes: result.warnings.join(' ') }),
          duration: 0,
        });
      }
      onDeployed?.();
      onClose();
    } catch (err) {
      // 401: the auth redirect is the feedback. runAction toasted everything else.
      if (err instanceof ActionError && err.status === 401) return;
      setError(err instanceof Error ? err.message : t('policies:software.deploymentWizard.deploymentFailed'));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  return (
    <Dialog
      open
      onClose={close}
      title={t('devices:deployToDevice.title', { hostname: deviceName })}
      labelledBy={`${uid}-title`}
      maxWidth="xl"
      className="flex max-h-[85vh] flex-col p-6"
    >
      <form onSubmit={(event) => void deploy(event)} className="flex min-h-0 flex-1 flex-col gap-4" data-testid="deploy-to-device">
        <h2 id={`${uid}-title`} className="text-lg font-semibold">
          {t('devices:deployToDevice.title', { hostname: deviceName })}
        </h2>
        <div className="relative">
          <Search aria-hidden className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            aria-label={t('policies:software.deploymentWizard.searchSoftware')}
            placeholder={t('policies:software.deploymentWizard.searchSoftware')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            // Enter in the search field is not a deployment.
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.preventDefault();
            }}
            className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
          {unread && (
            <ErrorState
              size="sm"
              title={t('policies:software.deploymentWizard.packageReadFailed')}
              onRetry={read.reload}
              testId="deploy-to-device-read-error"
            />
          )}
          <StateRegion label={t('policies:software.deploymentWizard.selectSoftware')} className="space-y-2">
            {read.error ? (
              <LoadErrorState
                size="sm"
                error={read.error}
                title={t('policies:software.deploymentWizard.catalogFailed')}
                onRetry={read.reload}
                testId="deploy-to-device-load-error"
              />
            ) : !read.data || (packagePage.settling && found.length === 0) ? (
              <LoadingState layout="rows" rows={4} testId="deploy-to-device-loading" />
            ) : found.length === 0 && needle ? (
              <NoMatchState
                object={t('common:stateParts.objects.packages')}
                size="sm"
                onClearFilters={() => setQuery('')}
                testId="deploy-to-device-no-match"
              />
            ) : found.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">
                {t('policies:software.deploymentWizard.noSoftwarePackagesAvailable')}
              </p>
            ) : (
              offered.map(({ item, install: how }) => (
                <label
                  key={item.id}
                  className={cn(
                    'flex cursor-pointer items-center gap-3 rounded-lg border px-4 py-3 hover:border-primary/50',
                    chosen?.id === item.id ? 'border-primary bg-primary/5' : 'bg-card',
                  )}
                >
                  <input
                    type="radio"
                    name={`${uid}-package`}
                    checked={chosen?.id === item.id}
                    onChange={() => {
                      setChosen(item);
                      setError(null);
                    }}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold">{item.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">{item.vendor}</span>
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {'version' in how ? how.version.version : t('policies:software.deploymentWizard.managedByPackageManager')}
                  </span>
                </label>
              ))
            )}
          </StateRegion>
          {hidden > 0 && !read.error && (
            <p className="text-xs text-muted-foreground" data-testid="deploy-to-device-hidden">
              {t('devices:deployToDevice.hidden', { count: hidden })}
            </p>
          )}
        </div>
        {pages && packagePage.total !== null && (
          <ListPager
            page={packagePage.page}
            pageSize={PACKAGE_PAGE_SIZE}
            pageSizes={[PACKAGE_PAGE_SIZE]}
            total={packagePage.total}
            pageRowCount={found.length}
            busy={read.loading}
            onPageChange={packagePage.setPage}
            onPageSizeChange={() => undefined}
            testId="deploy-to-device-pages"
          />
        )}
        {chosen && install && (
          <p className="text-sm" data-testid="deploy-to-device-summary">
            {t('devices:deployToDevice.summary', {
              name: 'version' in install ? `${chosen.name} ${install.version.version}` : chosen.name,
              hostname: deviceName,
            })}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive" data-testid="deploy-to-device-error">
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <a
            href={deployDevicesPath([device.id], orgId)}
            // On the Software page itself the link only moves the hash: the window makes room for the wizard.
            onClick={(event) => {
              if (claimSamePageHashClick(event)) close();
            }}
            className="text-sm text-primary underline-offset-4 hover:underline"
            data-testid="deploy-to-device-advanced"
          >
            {t('devices:deployToDevice.advanced')}
          </a>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={close}
              disabled={sending}
              className="h-10 rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              {t('common:actions.cancel')}
            </button>
            <button
              type="submit"
              disabled={!install || sending}
              className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              data-testid="deploy-to-device-submit"
            >
              {sending && <Loader2 aria-hidden className="h-4 w-4 animate-spin" />}
              {t('devices:deployToDevice.deploy')}
            </button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}
