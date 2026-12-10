import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

// The Privileged Access tab decides elevation capture for every device the
// policy reaches, so saving it needs pam.manage_policy. A user without it sees
// the tab read-only with one line naming the permission, and no Save; the
// policy's other tabs save as before (each tab saves only its own link). An
// unknown permission list (a session from before the field) is left to the
// server, as the page's own devices.write rule does.
type Perm = { resource: string; action: string };
const state = vi.hoisted(() => ({ permissions: undefined as Perm[] | undefined }));

vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: Perm[] | undefined } }) => unknown) => selector({ user: { permissions: state.permissions } }),
    { getState: () => ({ tokens: null }) },
  ),
}));

const saveMock = vi.fn(async () => ({ id: 'link-1' }));
vi.mock('./useFeatureLink', () => ({
  useFeatureLink: () => ({ save: saveMock, remove: vi.fn(async () => true), saving: false, error: null, clearError: vi.fn() }),
}));

import PamTab from './PamTab';
import type { FeatureTabProps } from './types';

const props: FeatureTabProps = {
  policyId: 'policy-1',
  existingLink: { id: 'link-1', featureType: 'pam', featurePolicyId: null, inlineSettings: { uacInterceptionEnabled: true } } as any,
  linkedPolicyId: null,
  onLinkChanged: vi.fn(),
};

const saveButton = () => screen.queryAllByRole('button').find((b) => /save/i.test(b.textContent ?? ''));
const WRITE: Perm[] = [{ resource: 'devices', action: 'write' }];

describe('PamTab for a user without pam.manage_policy', () => {
  beforeEach(() => {
    saveMock.mockClear();
  });

  it('is read-only: the toggle is disabled, no Save is offered, and one line names the permission', () => {
    state.permissions = WRITE;
    render(<PamTab {...props} />);
    expect((screen.getByTestId('pam-tab-capture-toggle') as HTMLButtonElement).disabled).toBe(true);
    expect(saveButton()).toBeUndefined();
    expect(screen.getByTestId('pam-tab-manage-policy-notice').textContent).toMatch(/pam\.manage_policy/);
  });

  it('is editable with pam.manage_policy', () => {
    state.permissions = [...WRITE, { resource: 'pam', action: 'manage_policy' }];
    render(<PamTab {...props} />);
    expect((screen.getByTestId('pam-tab-capture-toggle') as HTMLButtonElement).disabled).toBe(false);
    expect(saveButton()).toBeTruthy();
    expect(screen.queryByTestId('pam-tab-manage-policy-notice')).toBeNull();
  });

  it('is editable for a wildcard grant, and when the permission list is not known yet', () => {
    state.permissions = [{ resource: '*', action: '*' }];
    const { unmount } = render(<PamTab {...props} />);
    expect(saveButton()).toBeTruthy();
    unmount();
    state.permissions = undefined;
    render(<PamTab {...props} />);
    expect(saveButton()).toBeTruthy();
  });
});
