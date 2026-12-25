import { describe, it, expect } from 'vitest';
import { MOST_RESTRICTIVE_REMOTE_ACCESS_SETTINGS, stricterPromptConfig, stricterRemoteAccessSettings } from './remoteAccessRestriction';
import type { RemoteAccessSettings } from './remoteAccessPolicy';
import type { RemoteSessionPromptConfig } from '../routes/remote/helpers';

const OPEN: RemoteAccessSettings = {
  webrtcDesktop: true,
  vncRelay: true,
  remoteTools: true,
  clipboardHostToViewer: true,
  audioHostToViewer: true,
  clipboardViewerToHost: true,
  enableProxy: true,
  defaultAllowedPorts: [80, 443, 8080],
  autoEnableProxy: true,
  maxConcurrentTunnels: 5,
  idleTimeoutMinutes: 30,
  maxSessionDurationHours: 8,
};

const PROMPT: RemoteSessionPromptConfig = {
  mode: 'notify',
  consentUnavailableBehavior: 'proceed',
  notifyOnEnd: true,
  showIndicator: true,
  identityLevel: 'name_email',
  allowUserEndSession: true,
};

describe('stricterRemoteAccessSettings', () => {
  it('keeps a capability only when both sides allow it', () => {
    const merged = stricterRemoteAccessSettings(OPEN, { ...OPEN, vncRelay: false, clipboardHostToViewer: false });
    expect(merged.vncRelay).toBe(false);
    expect(merged.clipboardHostToViewer).toBe(false);
    expect(merged.webrtcDesktop).toBe(true);
  });

  it('allows sound only when both sides allow it, and never in the most restrictive settings', () => {
    const closed = { ...OPEN, audioHostToViewer: false };
    expect(stricterRemoteAccessSettings(OPEN, OPEN).audioHostToViewer).toBe(true);
    expect(stricterRemoteAccessSettings(OPEN, closed).audioHostToViewer).toBe(false);
    expect(stricterRemoteAccessSettings(closed, OPEN).audioHostToViewer).toBe(false);
    expect(MOST_RESTRICTIVE_REMOTE_ACCESS_SETTINGS.audioHostToViewer).toBe(false);
  });

  it('is symmetric for every toggle', () => {
    const closed = { ...OPEN, webrtcDesktop: false, remoteTools: false, enableProxy: false, autoEnableProxy: false };
    expect(stricterRemoteAccessSettings(OPEN, closed)).toEqual(stricterRemoteAccessSettings(closed, OPEN));
  });

  it('turns the network proxy and its auto-enable off when either side turns them off', () => {
    for (const key of ['enableProxy', 'autoEnableProxy'] as const) {
      expect(stricterRemoteAccessSettings(OPEN, { ...OPEN, [key]: false })[key]).toBe(false);
      expect(stricterRemoteAccessSettings({ ...OPEN, [key]: false }, OPEN)[key]).toBe(false);
      expect(stricterRemoteAccessSettings(OPEN, OPEN)[key]).toBe(true);
    }
  });

  it('takes the smaller limits and only the ports both allow', () => {
    const merged = stricterRemoteAccessSettings(OPEN, {
      ...OPEN,
      defaultAllowedPorts: [443, 22],
      maxConcurrentTunnels: 2,
      maxSessionDurationHours: 12,
    });
    expect(merged.defaultAllowedPorts).toEqual([443]);
    expect(merged.maxConcurrentTunnels).toBe(2);
    expect(merged.maxSessionDurationHours).toBe(8);
  });

  it('treats an idle timeout of 0 as "never", so any positive timeout wins', () => {
    expect(stricterRemoteAccessSettings({ ...OPEN, idleTimeoutMinutes: 0 }, { ...OPEN, idleTimeoutMinutes: 45 }).idleTimeoutMinutes).toBe(45);
    expect(stricterRemoteAccessSettings({ ...OPEN, idleTimeoutMinutes: 20 }, { ...OPEN, idleTimeoutMinutes: 0 }).idleTimeoutMinutes).toBe(20);
    expect(stricterRemoteAccessSettings({ ...OPEN, idleTimeoutMinutes: 0 }, { ...OPEN, idleTimeoutMinutes: 0 }).idleTimeoutMinutes).toBe(0);
  });
});

describe('stricterPromptConfig', () => {
  it('ranks consent over notify over off', () => {
    expect(stricterPromptConfig({ ...PROMPT, mode: 'off' }, { ...PROMPT, mode: 'notify' }).mode).toBe('notify');
    expect(stricterPromptConfig({ ...PROMPT, mode: 'consent' }, { ...PROMPT, mode: 'off' }).mode).toBe('consent');
  });

  it('blocks when either side blocks', () => {
    expect(stricterPromptConfig(PROMPT, { ...PROMPT, consentUnavailableBehavior: 'block' }).consentUnavailableBehavior).toBe('block');
    expect(stricterPromptConfig({ ...PROMPT, consentUnavailableBehavior: 'block' }, PROMPT).consentUnavailableBehavior).toBe('block');
  });

  it('keeps the notices, indicator and user end-session on when either side has them on', () => {
    const quiet = { ...PROMPT, notifyOnEnd: false, showIndicator: false, allowUserEndSession: false };
    expect(stricterPromptConfig(quiet, PROMPT)).toMatchObject({ notifyOnEnd: true, showIndicator: true, allowUserEndSession: true });
    expect(stricterPromptConfig(quiet, quiet)).toMatchObject({ notifyOnEnd: false, showIndicator: false, allowUserEndSession: false });
  });

  it('leaves the technician identity level as the base resolved it', () => {
    expect(stricterPromptConfig({ ...PROMPT, identityLevel: 'generic' }, { ...PROMPT, identityLevel: 'name_email' }).identityLevel).toBe('generic');
    expect(stricterPromptConfig({ ...PROMPT, identityLevel: 'name_email' }, { ...PROMPT, identityLevel: 'generic' }).identityLevel).toBe('name_email');
  });
});
