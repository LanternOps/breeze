import { useEffect, useState } from 'react';

import { systemLine, useDeviceInfo } from '../computer/deviceInfo';
import { useT } from '../i18n/uiContext';
import { useOsAccount } from './osAccount';

/**
 * "This computer" on Home: the name a help desk asks for, with Copy, the
 * signed-in account and the system. W02 (Task 12) adds IP and serial.
 */
export function ComputerCard() {
  const t = useT();
  const { device, failed } = useDeviceInfo();
  const account = useOsAccount();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch (err) {
      console.warn('[assist] could not copy the computer name', err);
    }
  };

  const signedIn = account.realName ?? account.username;
  const system = device ? systemLine(device) : '';

  return (
    <section className="ws-card ws-computer-card" data-testid="home-computer" aria-labelledby="home-computer-title">
      <h2 id="home-computer-title" className="ws-card-title">
        {t('home.computer.title')}
      </h2>
      {failed && (
        <p className="ws-card-note" role="status">
          {t('deviceInfo.loadFailed')}
        </p>
      )}
      {device?.hostname && (
        <div className="ws-computer-name-row">
          <span className="ws-computer-name">{device.hostname}</span>
          <button
            type="button"
            className="helper-btn helper-btn-sm"
            onClick={() => void copy(device.hostname)}
            aria-label={t('home.computer.copyName')}
          >
            {copied ? t('home.computer.copied') : t('home.computer.copy')}
          </button>
        </div>
      )}
      <dl className="ws-kv">
        {signedIn && (
          <>
            <dt>{t('home.computer.signedIn')}</dt>
            <dd>{signedIn}</dd>
          </>
        )}
        {system && (
          <>
            <dt>{t('home.computer.system')}</dt>
            <dd>{system}</dd>
          </>
        )}
      </dl>
    </section>
  );
}
