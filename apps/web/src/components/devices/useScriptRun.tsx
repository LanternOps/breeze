import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { formatNumber } from '@/lib/i18n/format';
import { useTranslation } from 'react-i18next';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { usePermissions } from '@/lib/permissions';
import { scopeConfirmMessage } from '@/lib/scopeConfirmMessage';
import { useOrgStore } from '@/stores/orgStore';
import { executeScript } from '../../services/deviceActions';
import { admissionReasonsSummary } from '../scripts/admissionReason';
import type { ScheduleTarget } from '../scripts/schedule/scheduleRules';
import { useScheduleScript } from '../scripts/schedule/useScheduleScript';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import type { Device } from './deviceTypes';
import { toastUnknownScriptOutcome } from './scriptOutcomeToast';
import ScriptPickerModal, { type Script, type ScriptRunAsSelection } from './ScriptPickerModal';

/**
 * A device a script is to run on. One that no page showed has only its id, also
 * as its `hostname`; its `orgId` is then empty or the one the list was asked for.
 */
export type ScriptTarget = Pick<Device, 'id' | 'hostname' | 'os' | 'orgId'>
  & Partial<Pick<Device, 'status' | 'displayName'>>
  & { siteId?: string | null };

/**
 * The devices for **Schedule…**. Of one that no page showed nothing is claimed:
 * its organization and name are read on the press, so a flow is never made for
 * an organization that nobody saw the device in.
 */
const toScheduleTarget = (devices: ScriptTarget[]): Extract<ScheduleTarget, { type: 'devices' }> => ({
  type: 'devices',
  devices: devices.map(({ id, hostname, displayName, orgId, siteId, os }) => (hostname === id
    ? { id, name: id }
    : {
        id,
        name: deviceDisplayLabel(displayName, hostname, id),
        orgId: orgId || undefined,
        siteId: siteId || undefined,
        os: os || undefined,
      })),
});

type PendingRun = {
  script: Script;
  runAs: ScriptRunAsSelection;
  parameters?: Record<string, unknown>;
  devices: ScriptTarget[];
};

type Options = {
  /** What the devices belong to (organization, site, application). Another value closes the dialogs without sending. */
  scopeKey: string;
  /** The one organization whose scripts are offered; null for those of every organization, absent for the switcher's. */
  orgId?: string | null;
  /** The page's own check that these devices may still be acted on. */
  canAct?: (devices: ScriptTarget[]) => boolean;
  /** The page's one-action-at-a-time flag. */
  busy: boolean;
  setBusy: (busy: boolean) => void;
  /** For a list that ticks its rows again when the person comes back from the flow editor. */
  leaving?: {
    /** What the list wants back; asked for when **Schedule…** is pressed. */
    selection: () => unknown;
    /** Gets the key of the stored choice before the page is left. */
    keepKey: (key: string) => void;
  };
};

/**
 * Run script on chosen devices: the script picker, the question that names the
 * script and its devices, the request, and what the server said for each
 * device. The Devices page and the devices of an application share it.
 * **Schedule…** in the picker sends nothing: it opens the flow editor with the
 * script and these devices filled in.
 */
export function useScriptRun({ scopeKey, orgId, canAct = () => true, busy, setBusy, leaving }: Options): {
  open: (devices: ScriptTarget[]) => void;
  dialogs: ReactNode;
} {
  const { t } = useTranslation(['devices', 'scripts']);
  /** Where the runs just queued are listed, also those that wait for their device. */
  const openRuns = (scriptId: string) => ({
    label: t('devicesPage.toasts.openScriptRuns'),
    onClick: () => void navigateTo(`/scripts/${scriptId}/executions`),
  });
  const organizations = useOrgStore((state) => state.organizations);
  const [picking, setPicking] = useState<ScriptTarget[] | null>(null);
  const [pending, setPending] = useState<PendingRun | null>(null);
  const sending = useRef(false);

  const { permissions, can } = usePermissions();
  // Not while the permissions are read again: then the server decides.
  const forbidden = permissions !== undefined && !can('scripts', 'execute');
  useEffect(() => {
    if (!forbidden) return;
    setPicking(null);
    setPending(null);
  }, [forbidden]);

  const [shownScope, setShownScope] = useState(scopeKey);
  useEffect(() => {
    if (shownScope === scopeKey) return;
    setShownScope(scopeKey);
    setPicking(null);
    setPending(null);
  }, [scopeKey, shownScope]);
  // Nothing of the earlier scope is drawn, also not until the effect ran.
  const inScope = shownScope === scopeKey && !forbidden;

  const scheduling = useScheduleScript();
  const scheduleTarget = useMemo(() => toScheduleTarget(picking ?? []), [picking]);
  // What is on screen now, for the time after the organization was read. Each
  // opening has a list of its own (see `open`), so it also tells two openings apart.
  const onScreen = useRef<{ devices: ScriptTarget[] | null; canAct: typeof canAct }>({ devices: null, canAct });
  onScreen.current = { devices: inScope ? picking : null, canAct };

  const os = useMemo(() => {
    // A device the list resolved but never showed has no OS here (#13860).
    const unique = [...new Set((picking ?? []).map((d) => d.os).filter(Boolean))];
    return unique.length > 0 ? unique : undefined;
  }, [picking]);

  const open = (devices: ScriptTarget[]) => {
    if (forbidden) {
      showToast({ type: 'error', message: t('devicesPage.toasts.scriptNotPermitted') });
      return;
    }
    if (devices.length === 0) {
      showToast({ type: 'error', message: t('devicesPage.toasts.selectDeviceForScript') });
      return;
    }
    setPicking([...devices]);
  };

  const handleSelect = (script: Script, runAs: ScriptRunAsSelection, parameters?: Record<string, unknown>) => {
    if (!picking || !canAct(picking)) return;
    // The picker calls onClose() right after onSelect(), so the question keeps the devices itself.
    setPending({ script, runAs, parameters, devices: picking });
  };

  const handleSchedule = async (script: Script, runAs: ScriptRunAsSelection, parameters?: Record<string, unknown>, leaveOut: string[] = []) => {
    const devices = picking;
    if (!devices) return;
    const isOpen = () => onScreen.current.devices === devices;
    const mayAct = () => onScreen.current.canAct(devices);
    let listSelection: unknown;
    try {
      listSelection = leaving?.selection();
    } catch (err) {
      // Only the way back is poorer for it.
      console.warn('[useScriptRun] the list did not give its selection', err);
    }
    const left = mayAct() && await scheduling.schedule(
      { script, runAs, parameters, target: { ...scheduleTarget, devices: scheduleTarget.devices.filter(({ id }) => !leaveOut.includes(id)) } },
      { isCurrent: () => isOpen() && mayAct(), listSelection, keepKey: leaving?.keepKey },
    );
    // Back shows the page without the dialog. It also closes, as for a run, when
    // the page no longer has the devices; otherwise it stays and says why.
    if (isOpen() && (left || !mayAct())) setPicking(null);
  };

  const send = async ({ script, runAs, parameters, devices }: PendingRun) => {
    if (!canAct(devices) || busy || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const result = await executeScript(script.id, devices.map((d) => d.id), parameters, runAs);
      const admitted = result.targets.filter((target) => target.admission === 'admitted');
      const refused = result.targets.filter((target) => target.admission !== 'admitted');

      if (admitted.length === 0) {
        const reasons = admissionReasonsSummary(t, refused);
        showToast({ type: 'error', message: `${t('devicesPage.toasts.scriptQueueFailed')}: ${reasons}` });
        return;
      }

      if (refused.length > 0) {
        const reasons = admissionReasonsSummary(t, refused);
        showToast({
          type: 'warning',
          message: t('deviceGroupsPage.bulkScriptPartiallyQueued', {
            admitted: admitted.length,
            total: result.targets.length,
            refused: refused.length,
            reasons,
          }),
          action: openRuns(script.id),
        });
      } else if (devices.length === 1) {
        // #11553: an offline device only picks the script up on reconnect; say so.
        const queuedParams = { script: script.name, hostname: devices[0].hostname };
        if (admitted[0]?.delivery === 'indeterminate') {
          showToast({ type: 'warning', message: t('devicesPage.toasts.scriptDeliveryUnknownOne', queuedParams), action: openRuns(script.id) });
          return;
        }
        showToast({
          type: 'success',
          message: admitted[0]?.delivery === 'queued_offline'
            ? t('devicesPage.toasts.scriptQueuedOneOffline', queuedParams)
            : t('devicesPage.toasts.scriptQueuedOne', queuedParams),
          action: openRuns(script.id),
        });
      } else {
        const waiting = admitted.filter((target) => target.delivery === 'queued_offline').length;
        const unknown = admitted.filter((target) => target.delivery === 'indeterminate').length;
        showToast({
          type: unknown > 0 ? 'warning' : 'success',
          message: [
            t('devicesPage.toasts.scriptQueuedMany', { script: script.name, count: admitted.length }),
            ...(waiting > 0 ? [t('devicesPage.confirmRunOffline', { count: waiting })] : []),
            ...(unknown > 0 ? [t('scripts:scriptExecutionModal.toasts.deliveryUnknown', { count: unknown, formatted: formatNumber(unknown) })] : []),
          ].join('. '),
          action: openRuns(script.id),
        });
      }
    } catch (err) {
      if (toastUnknownScriptOutcome(err, script.id, t)) return;
      showToast({ type: 'error', message: err instanceof Error ? err.message : t('devicesPage.toasts.scriptQueueFailed') });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const question = inScope ? pending : null;
  const orgIds = [...new Set((question?.devices ?? []).map((d) => d.orgId).filter(Boolean))];
  const orgNames = orgIds.length > 0
    ? orgIds.map((id) => organizations.find((o) => o.id === id)?.name ?? id)
    : [t('devicesPage.selectedOrganization')];
  // Only what a page showed: a device it never loaded has no known status.
  const offline = (question?.devices ?? []).filter((d) => d.status === 'offline').length;
  const statusUnknown = (question?.devices ?? []).some((d) => d.status === undefined || d.status === 'unknown');
  const action = question ? t('devicesPage.confirmRunAction', { script: question.script.name }) : '';

  const dialogs = (
    <>
      <ScriptPickerModal
        isOpen={inScope && picking !== null}
        orgId={orgId}
        onClose={() => setPicking(null)}
        onSelect={handleSelect}
        deviceHostname={picking?.length === 1 ? picking[0].hostname : undefined}
        deviceCount={picking?.length}
        deviceOs={os}
        schedule={scheduling.available ? {
          chosen: {
            devices: scheduleTarget.devices,
            onScheduleWithout: (leaveOut, script, runAs, parameters) => void handleSchedule(script, runAs, parameters, leaveOut),
          },
          blockFor: (script) => scheduling.blockFor(script, scheduleTarget),
          onSchedule: (...choice) => void handleSchedule(...choice),
          busy: scheduling.busy,
          message: scheduling.message,
        } : undefined}
      />
      {question && (
        <ConfirmDialog
          open={true}
          onClose={() => setPending(null)}
          onConfirm={() => {
            setPending(null);
            void send(question);
          }}
          title={t('devicesPage.confirmScriptRun')}
          variant="warning"
          confirmLabel={t('common:actions.run')}
          confirmTestId="confirm-fleet-action"
          message={
            // A device that no page showed can be another customer's: do not name only the known ones.
            question.devices.some((d) => !d.orgId)
              ? t('devicesPage.confirmRunOrgsUnknown', { action, total: question.devices.length })
              : scopeConfirmMessage({ action, deviceCount: question.devices.length, orgNames })
          }
          isLoading={busy}
        >
          {offline > 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="confirm-script-offline">
              {statusUnknown
                ? t('devicesPage.confirmRunOfflineAtLeast', { count: offline })
                : t('devicesPage.confirmRunOffline', { count: offline })}
            </p>
          ) : null}
        </ConfirmDialog>
      )}
    </>
  );
  return { open, dialogs };
}
