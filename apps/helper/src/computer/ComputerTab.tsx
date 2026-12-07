import { useChatStore } from '../stores/chatStore';
import { useT, useUiContext } from '../i18n/uiContext';
import { formatRelativeTime } from '../i18n/relativeTime';
import { systemLine, useDeviceInfo } from './deviceInfo';

/*
 * This computer (spec §3.6). #13240 W01 moves the old Device Info view here
 * with the data it had; W02 (Task 12) rewrites it around values read on the
 * computer, so it works offline.
 */

function Field({ label, value, tone }: { label: string; value: string; tone?: 'ok' | 'bad' }) {
  return (
    <div className="ws-field">
      <div className="ws-field-label">{label}</div>
      <div className={`ws-field-value${tone ? ` ws-field-value-${tone}` : ''}`}>{value}</div>
    </div>
  );
}

export function ComputerTab() {
  const t = useT();
  const { locale } = useUiContext();
  const { device, loading, failed } = useDeviceInfo();
  const assistVersion = useChatStore().agentConfig?.helper_version;

  return (
    <div className="ws-computer" data-testid="computer-tab">
      {loading && (
        <div className="helper-history-loading">
          <span className="helper-spinner" />
          <span>{t('shell.loading')}</span>
        </div>
      )}
      {failed && (
        <div className="helper-error-banner" role="alert">
          <span>{t('deviceInfo.loadFailed')}</span>
        </div>
      )}
      {device && (
        <div className="ws-fields">
          {device.hostname && <Field label={t('deviceInfo.hostname')} value={device.hostname} />}
          {systemLine(device) && <Field label={t('deviceInfo.os')} value={systemLine(device)} />}
          <Field
            label={t('deviceInfo.status')}
            value={device.status === 'online' ? t('deviceInfo.online') : t('deviceInfo.offline')}
            tone={device.status === 'online' ? 'ok' : 'bad'}
          />
          {device.lastSeenAt && (
            <Field label={t('deviceInfo.lastCheckin')} value={formatRelativeTime(device.lastSeenAt, locale)} />
          )}
          {device.agentVersion && <Field label={t('deviceInfo.agentVersion')} value={device.agentVersion} />}
          {assistVersion && <Field label={t('deviceInfo.assistVersion')} value={assistVersion} />}
        </div>
      )}
    </div>
  );
}
