import '@/lib/i18n';
import { render, waitFor } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import AdminAuditPage from './AdminAuditPage';
import AntivirusPage from './AntivirusPage';
import EncryptionPage from './EncryptionPage';
import FirewallPage from './FirewallPage';
import PasswordPolicyPage from './PasswordPolicyPage';
import RecommendationsPage from './RecommendationsPage';
import UserRiskPage from './UserRiskPage';

type Claim = (event: { state: unknown }) => boolean;
const host = window as unknown as { __breezeSamePageHistory?: { claim: (fn: Claim) => () => void } };
let claims: Claim[];

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  claims = [];
  host.__breezeSamePageHistory = { claim: (fn) => { claims.push(fn); return () => { claims = claims.filter((c) => c !== fn); }; } };
  fetchWithAuth.mockReset().mockReturnValue(new Promise(() => {}));
});
afterEach(() => {
  delete host.__breezeSamePageHistory;
  // The step to another page is over: the hook learns its address anew.
  document.dispatchEvent(new Event('astro:after-swap'));
});

describe('Back between two addresses of one page', () => {
  it.each<[string, ComponentType]>([
    ['/security/encryption', EncryptionPage],
    ['/security/firewall', FirewallPage],
    ['/security/password-policy', PasswordPolicyPage],
    ['/security/antivirus', AntivirusPage],
    ['/security/admin-audit', AdminAuditPage],
    ['/security/recommendations', RecommendationsPage],
    ['/security/user-risk', UserRiskPage],
  ])('%s stays as it is, and is not loaded again', async (path, Page) => {
    window.history.replaceState({ index: 1 }, '', path);
    render(<Page />);
    await waitFor(() => expect(claims.length).toBeGreaterThan(0));
    window.history.replaceState({ index: 0 }, '', `${path}#q=x`);
    expect(claims.some((claim) => claim({ state: window.history.state }))).toBe(true);
    // A step to another page is not the page's to take.
    window.history.replaceState({ index: 0 }, '', '/devices');
    expect(claims.some((claim) => claim({ state: window.history.state }))).toBe(false);
  });
});
