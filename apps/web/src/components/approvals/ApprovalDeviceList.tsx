import { Fragment, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AiApprovalDeviceList } from '@breeze/shared';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { cn } from '@/lib/utils';
import { DeviceName } from './ApprovalNames';

/** How many names a card shows before "and N more" (#14795). */
export const APPROVAL_DEVICE_LIST_CAP = 10;

/**
 * #14795: the devices an assistant software removal is approved for, as the
 * server named them for this reader (`AiApprovalDeviceList`): names for the
 * devices they may see, a count for the rest. Shown on the Action approvals
 * card and on the chat approval card. A short inline list of names, not a
 * device table: nothing here is selectable, and each name opens its device.
 */
export default function ApprovalDeviceList({
  list,
  testId,
  className,
}: {
  list: AiApprovalDeviceList;
  testId: string;
  className?: string;
}) {
  const { t } = useTranslation('approvals');
  const [expanded, setExpanded] = useState(false);
  const { devices } = list;
  const overflow = devices.length - APPROVAL_DEVICE_LIST_CAP;
  const shown = expanded || overflow <= 0 ? devices : devices.slice(0, APPROVAL_DEVICE_LIST_CAP);

  return (
    <div className={cn('text-sm', className)} data-testid={testId}>
      <p className="font-medium text-foreground">
        {list.orgName
          ? t('removalDevices.heading', { count: list.total, org: list.orgName })
          : t('removalDevices.headingNoOrg', { count: list.total })}
      </p>
      {shown.length > 0 && (
        <p className="mt-0.5 break-words text-foreground/80">
          {shown.map((d, i) => (
            <Fragment key={d.id}>
              {i > 0 && ', '}
              <DeviceName id={d.id} name={deviceDisplayLabel(d.displayName, d.hostname)} />
            </Fragment>
          ))}
          {!expanded && overflow > 0 && (
            <> {t('removalDevices.more', { count: overflow })}</>
          )}
          {overflow > 0 && (
            <>
              {' '}
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded((open) => !open)}
                className="text-xs font-medium text-primary underline"
              >
                {expanded ? t('removalDevices.showFewer') : t('removalDevices.showAll')}
              </button>
            </>
          )}
        </p>
      )}
      {list.notViewable > 0 && (
        <p className="mt-0.5 text-muted-foreground">
          {devices.length > 0
            ? t('removalDevices.notViewable', { count: list.notViewable })
            : t('removalDevices.notViewableNone', { count: list.notViewable })}
        </p>
      )}
      {list.notFound > 0 && (
        <p className="mt-0.5 text-muted-foreground">
          {t('removalDevices.notFound', { count: list.notFound })}
        </p>
      )}
    </div>
  );
}
