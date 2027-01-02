import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { UseDeviceOptionsResult } from '../../hooks/useDeviceOptions';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';

interface Props {
  options: UseDeviceOptionsResult;
  deviceId: string;
  onChange: (deviceId: string) => void;
  search: string;
  onSearchChange: (search: string) => void;
  /** No organization yet: there is nothing to choose from. */
  disabled: boolean;
  /** A link named a device that is still being checked. */
  checking: boolean;
  /** A link named a device that could not be read, or is not in this organization. */
  linkFailed: boolean;
}

/** The optional device of a new ticket: its name, and the shared device list behind a button. */
export default function CreateTicketDeviceField({ options, deviceId, onChange, search, onSearchChange, disabled, checking, linkFailed }: Props) {
  const { t } = useTranslation('tickets');
  const [open, setOpen] = useState(false);
  const device = options.options.find((d) => d.id === deviceId);
  const showPicker = open && !disabled && !checking;
  const buttonCls = 'rounded-md border px-3 py-1.5 text-sm hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50';
  const openButton = useRef<HTMLButtonElement>(null);
  // An arrow key chooses the next device at once: the list stays open for the one after it.
  const byArrow = useRef(false);
  const close = () => { setOpen(false); onSearchChange(''); openButton.current?.focus(); };

  return (
    <div role="group" aria-labelledby="ct-device-label">
      <p id="ct-device-label" className="text-sm font-medium">{t('createTicketPage.deviceOptional')}</p>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <span className="min-w-0 max-w-full break-words text-sm" data-testid="create-ticket-device-name" data-device-id={deviceId}>
          {checking
            ? t('createTicketPage.deviceChecking')
            : deviceId ? deviceDisplayLabel(device?.displayName, device?.hostname, t('createTicketPage.deviceChecking')) : t('ticketWorkbench.device.none')}
        </span>
        <button
          ref={openButton}
          type="button"
          className={buttonCls}
          disabled={disabled || checking}
          aria-expanded={showPicker}
          onClick={() => (open ? close() : setOpen(true))}
          data-testid="create-ticket-device-open"
        >
          {deviceId ? t('ticketWorkbench.device.change') : t('ticketWorkbench.device.link')}
        </button>
        {deviceId && (
          <button type="button" className={buttonCls} onClick={() => onChange('')} data-testid="create-ticket-device-clear">
            {t('createTicketPage.removeDevice')}
          </button>
        )}
      </div>
      {linkFailed && !deviceId && (
        <p role="alert" className="mt-1 text-xs text-warning-ink" data-testid="create-ticket-device-link-failed">{t('createTicketPage.linkedDeviceLost')}</p>
      )}
      {showPicker && (
        <div
          onPointerDown={() => { byArrow.current = false; }}
          onKeyDown={(e) => {
            byArrow.current = e.key.startsWith('Arrow');
            // Enter in a field here would create the ticket.
            if (e.key !== 'Enter' || !(e.target instanceof HTMLInputElement)) return;
            e.preventDefault();
            if (e.target.type === 'radio') close();
          }}
        >
        <DeviceOptionPicker
          className="mt-2 rounded-md border p-2"
          result={options}
          selectedIds={deviceId ? [deviceId] : []}
          onSelectedIdsChange={([id]) => { onChange(id ?? ''); if (!byArrow.current) close(); }}
          search={search}
          onSearchChange={onSearchChange}
          selectionMode="single"
        />
        </div>
      )}
    </div>
  );
}
