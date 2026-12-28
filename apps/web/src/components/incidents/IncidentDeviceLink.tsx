import { useTranslation } from 'react-i18next';
import { EntityLink } from '../shared/EntityLink';

interface IncidentDeviceLinkProps {
  deviceId: string;
  /** From `useDeviceNames`: `undefined` while it loads, `null` when there is none to show. */
  name: string | null | undefined;
}

/** The device of an incident as a link to its record, also when its name cannot be read. */
export function IncidentDeviceLink({ deviceId, name }: IncidentDeviceLinkProps) {
  const { t } = useTranslation('common');
  if (name === undefined) return <span className="text-muted-foreground">{t('states.loading')}</span>;
  return (
    <EntityLink
      kind="device"
      id={deviceId}
      name={name ?? t('longTail.incidents.deviceNameUnavailable', { id: deviceId.slice(0, 8) })}
    />
  );
}
