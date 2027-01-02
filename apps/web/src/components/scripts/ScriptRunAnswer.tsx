import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { MouseEvent as ReactMouseEvent } from 'react';
import type { DeviceOption, ScriptTargetAdmission } from '@breeze/shared';
import { formatNumber } from '@/lib/i18n/format';
import { deviceLabelWithHostname } from '@/lib/deviceDisplayLabel';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { useOrgStore } from '../../stores/orgStore';
import { admissionReasonMessage } from './admissionReason';

interface ScriptRunAnswerProps {
  targets: readonly ScriptTargetAdmission[];
  /** The devices that the dialog has read. */
  options: readonly DeviceOption[];
  /** Names of devices that came in through a group. */
  groupLabels: ReadonlyMap<string, string> | undefined;
  /** The sites say which customer a device belongs to. */
  sites: readonly { id: string; orgId?: string }[];
  orgId: string | undefined;
  /** Goes back to the choice with exactly these devices. */
  onRunAgain(ids: string[], event: ReactMouseEvent): void;
}

/**
 * What became of each device of a run: the refused ones first, each with its
 * reason, then the queued ones as one line that opens. With devices of more
 * than one customer, each is named with its own.
 */
export function ScriptRunAnswer({ targets, options, groupLabels, sites, orgId, onRunAgain }: ScriptRunAnswerProps) {
  const { t } = useTranslation('scripts');
  const organizations = useOrgStore((state) => state.organizations);
  const known = useMemo(() => new Map(options.map((option) => [option.id, option])), [options]);
  // A device of a group was not read by the dialog, and so its site is not known.
  const unread = targets.map((target) => target.requestedDeviceId).filter((id) => !known.has(id));
  const read = useDeviceOptions({ includeIds: unread, orgId, enabled: unread.length > 0, limit: 1 });

  const customerNames = useMemo(() => {
    const ownerOfSite = new Map(sites.map((site) => [site.id, site.orgId]));
    const nameOfOrg = new Map(organizations.map((org) => [org.id, org.name]));
    const owners = new Map<string, string>();
    for (const option of [...read.options, ...known.values()]) {
      const owner = option.siteId ? ownerOfSite.get(option.siteId) : undefined;
      if (owner) owners.set(option.id, owner);
    }
    const inRun = new Set(targets.flatMap((target) => owners.get(target.requestedDeviceId) ?? []));
    if (inRun.size < 2) return new Map<string, string>();
    return new Map([...owners].flatMap(([id, owner]) => {
      const name = nameOfOrg.get(owner);
      return name ? [[id, name] as const] : [];
    }));
  }, [known, organizations, read.options, sites, targets]);

  const labelOf = (id: string) => {
    const option = known.get(id) ?? read.options.find((one) => one.id === id);
    return deviceLabelWithHostname(option?.displayName, option?.hostname ?? groupLabels?.get(id), id, customerNames.get(id));
  };

  const refused = targets.filter((target) => target.admission !== 'admitted');
  const queued = targets.filter((target) => target.admission === 'admitted');

  return (
    <div className="space-y-3">
      {refused.length > 0 && (
        <section data-testid="script-run-refused" className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-sm font-semibold">
              {t('scriptExecutionModal.admission.refusedCount', { count: refused.length, formatted: formatNumber(refused.length) })}
            </h4>
            <button
              type="button"
              data-testid="script-run-refused-again"
              onClick={(event) => onRunAgain(refused.map((target) => target.requestedDeviceId), event)}
              className="min-h-9 rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted"
            >
              {t('scriptExecutionModal.admission.runRefusedAgain', { count: refused.length, formatted: formatNumber(refused.length) })}
            </button>
          </div>
          <ul className="space-y-1">
            {refused.map((target) => (
              <li key={target.requestedDeviceId} className="rounded-md px-3 py-1.5 text-sm sm:flex sm:items-baseline sm:justify-between sm:gap-3">
                <span className="font-medium [overflow-wrap:anywhere]">{labelOf(target.requestedDeviceId)}</span>
                <span className="block text-xs text-muted-foreground sm:max-w-[60%] sm:text-right">
                  <span className="font-medium">
                    {t(/* i18n-dynamic */ `scriptExecutionModal.admission.notQueued.${target.admission}`, { defaultValue: target.admission })}
                  </span>
                  {target.reasonCode && (
                    <span className="ml-2" title={target.reasonCode}>{admissionReasonMessage(t, target.reasonCode)}</span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {queued.length > 0 && (
        <details data-testid="script-run-queued">
          <summary className="cursor-pointer rounded-md py-1.5 text-sm font-semibold pointer-coarse:py-3">
            {t('scriptExecutionModal.admission.queuedCount', { count: queued.length, formatted: formatNumber(queued.length) })}
          </summary>
          <ul className="space-y-1">
            {queued.map((target) => (
              <li key={target.requestedDeviceId} className="px-3 py-1.5 text-sm font-medium [overflow-wrap:anywhere]">
                {labelOf(target.requestedDeviceId)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
