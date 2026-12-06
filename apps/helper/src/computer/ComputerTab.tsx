import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

import { useChatStore } from '../stores/chatStore';
import { useT, useUiContext } from '../i18n/uiContext';
import { formatRelativeTime } from '../i18n/relativeTime';

/*
 * This computer (spec §3.6). #13240 W01 moves the old Device Info view here
 * with the data it had; W02 (Task 12) rewrites it around values read on the
 * computer, so it works offline.
 */

type DeviceInfo = {
  hostname: string;
  osType: string;
  osVersion: string;
  status: string;
  lastSeenAt?: string;
  agentVersion?: string;
};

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
  const [device, setDevice] = useState<DeviceInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { agentConfig } = useChatStore();
  const assistVersion = agentConfig?.helper_version;

  useEffect(() => {
    if (!agentConfig) return;
    let live = true;
    setLoading(true);
    setError(null);
    invoke<{ status: number; body: string }>('helper_fetch', {
      request: { url: `${agentConfig.api_url}/api/v1/helper/device-info`, method: 'GET' },
    })
      .then((res) => {
        if (!live) return;
        if (res.status >= 200 && res.status < 300) {
          const data = JSON.parse(res.body);
          setDevice({
            hostname: data.hostname || data.displayName || '',
            osType: data.osType || '',
            osVersion: data.osVersion || '',
            status: data.status || 'unknown',
            lastSeenAt: data.lastSeenAt,
            agentVersion: data.agentVersion,
          });
        } else {
          setError(t('deviceInfo.loadFailed'));
        }
      })
      .catch(() => {
        if (live) setError(t('deviceInfo.loadFailed'));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
    // `t` is only read for the error text; a locale change is no reason to refetch.
  }, [agentConfig]);

  return (
    <div className="ws-computer" data-testid="computer-tab">
      {loading && agentConfig && (
        <div className="helper-history-loading">
          <span className="helper-spinner" />
          <span>{t('shell.loading')}</span>
        </div>
      )}
      {error && (
        <div className="helper-error-banner" role="alert">
          <span>{error}</span>
        </div>
      )}
      {device && (
        <div className="ws-fields">
          {device.hostname && <Field label={t('deviceInfo.hostname')} value={device.hostname} />}
          {(device.osType || device.osVersion) && (
            <Field label={t('deviceInfo.os')} value={`${device.osType} ${device.osVersion}`.trim()} />
          )}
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
