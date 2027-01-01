import { beforeEach, describe, expect, it } from 'vitest';
import { monitorsListAddress, rememberMonitorsList } from './monitorsListAddress';
import { runLogoutHooks } from '../../stores/logoutHooks';

beforeEach(() => window.sessionStorage.clear());

describe('the address of the monitors list as it was last shown', () => {
  it('is the plain list when nothing was shown, or without a user', () => {
    expect(monitorsListAddress('u1', 'org-1')).toBe('/alerts/monitors');
    rememberMonitorsList(undefined, 'org-1', '#q=disk');
    expect(monitorsListAddress(undefined, 'org-1')).toBe('/alerts/monitors');
  });

  it('holds for one user and one organization', () => {
    rememberMonitorsList('u1', 'org-1', '#q=disk&page=2');
    expect(monitorsListAddress('u1', 'org-1')).toBe('/alerts/monitors#q=disk&page=2');
    expect(monitorsListAddress('u2', 'org-1')).toBe('/alerts/monitors');
    expect(monitorsListAddress('u1', 'org-2')).toBe('/alerts/monitors');
    expect(monitorsListAddress('u1', null)).toBe('/alerts/monitors');
  });

  it('is forgotten at sign-out', () => {
    rememberMonitorsList('u1', 'org-1', '#q=disk');
    runLogoutHooks();
    expect(window.sessionStorage).toHaveLength(0);
  });

  it('an entry that cannot be read is the plain list', () => {
    rememberMonitorsList('u1', 'org-1', '#q=disk');
    window.sessionStorage.setItem(window.sessionStorage.key(0)!, '{');
    expect(monitorsListAddress('u1', 'org-1')).toBe('/alerts/monitors');
  });
});
