import { useEffect, useState } from 'react';
import { listApproverDevices } from '../../stores/authenticator';

/** `unknown` while it is read; also `present` when it could not be read, as the approve itself finds out then. */
export type ApproverDeviceState = 'unknown' | 'present' | 'missing';

/** Whether the person has an approver device for this browser. Read only once it matters, and again on coming back from registering one elsewhere. */
export function useApproverDeviceState(needed: boolean): ApproverDeviceState {
  const [state, setState] = useState<ApproverDeviceState>('unknown');
  useEffect(() => {
    if (!needed || state === 'present') return;
    let active = true;
    const read = () => listApproverDevices().then(
      // A key on a phone cannot answer the check that the browser asks for.
      (devices) => { if (active) setState(devices.some((d) => d.kind === 'webauthn_platform') ? 'present' : 'missing'); },
      () => { if (active) setState((before) => (before === 'unknown' ? 'present' : before)); },
    );
    if (state === 'unknown') void read();
    window.addEventListener('focus', read);
    return () => {
      active = false;
      window.removeEventListener('focus', read);
    };
  }, [needed, state]);
  return state;
}
