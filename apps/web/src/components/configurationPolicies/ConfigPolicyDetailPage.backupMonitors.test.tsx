import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13380: creating a Backup link also attaches the built-in backup monitors
// server-side (a Monitors link, #13261). The page must re-read its links after
// that save, or Monitors shows Not set and its next save POSTs into a 409.
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { permissions: [{ resource: 'devices', action: 'write' }] } }),
}));
vi.mock('../../lib/authScope', () => {
  const getJwtClaims = vi.fn(() => ({ scope: 'organization' as const, orgId: 'org-1', partnerId: null }));
  return { getJwtClaims, useJwtClaims: () => ({ status: 'resolved' as const, claims: getJwtClaims() }) };
});
// The Backup stand-in reports a created link, as the real tab's Save does.
vi.mock('./featureTabs/BackupTab', () => ({
  default: (props: { onLinkChanged: (link: unknown, featureType: 'backup') => void }) => (
    <button type="button" data-testid="backup-save" onClick={() => props.onLinkChanged(BACKUP_LINK, 'backup')}>
      Save
    </button>
  ),
}));

import ConfigPolicyDetailPage from './ConfigPolicyDetailPage';
import { fetchWithAuth } from '../../stores/auth';
import { i18n } from '../../lib/i18n';

const BACKUP_LINK = { id: 'link-backup', featureType: 'backup', featurePolicyId: null, inlineSettings: {} };
const MONITORS_LINK = { id: 'link-monitors', featureType: 'monitors', featurePolicyId: null, inlineSettings: { items: [] } };

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

describe('ConfigPolicyDetailPage — links created beside a Backup save (#13380)', () => {
  let serverLinks: unknown[] = [];

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await i18n.changeLanguage('en');
    window.location.hash = '#backup';
    serverLinks = [];
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/configuration-policies/pol-1') {
        return json({
          id: 'pol-1', name: 'Test Policy', status: 'active', orgId: 'org-1', partnerId: null,
          featureLinks: serverLinks, parentPolicyId: null, parentPolicy: null, childPolicies: [],
        });
      }
      if (url === '/configuration-policies/pol-1/features') return json({ data: serverLinks });
      return json({ error: 'not found' }, 404);
    });
  });
  afterEach(() => {
    window.location.hash = '';
    vi.restoreAllMocks();
  });

  it('the Monitors link the server attached shows as Set here without a reload', async () => {
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    const monitorsRail = await screen.findByTestId('config-policy-rail-tab-monitors');
    expect(monitorsRail).toHaveAccessibleName(expect.stringMatching(/^Monitors, Not set/));

    serverLinks = [BACKUP_LINK, MONITORS_LINK];
    fireEvent.click(screen.getByTestId('backup-save'));

    await waitFor(() =>
      expect(screen.getByTestId('config-policy-rail-tab-monitors')).toHaveAccessibleName(
        expect.stringMatching(/^Monitors, Set here/),
      ),
    );
  });
});
