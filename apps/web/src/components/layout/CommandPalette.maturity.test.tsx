import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchWithAuthMock,
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn(async () => 'soft' as const) }));
// A fixture web path for a hidden key: no shipped manifest lists one yet.
vi.mock('@breeze/shared/featureOwnership', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared/featureOwnership')>();
  return {
    ...actual,
    hiddenFeatureForWebPath: (path: string) =>
      actual.hiddenFeatureForWebPathIn(path, [{ key: 'device_compare', webPaths: ['/devices/compare'] }]),
  };
});

import CommandPalette, { QUICK_ACTIONS, visibleQuickActions } from './CommandPalette';
import { useRecentsStore } from '../../stores/recentsStore';
import { useUiStore } from '../../stores/uiStore';
import { useFeaturesStore } from '../../stores/featuresStore';
import { useAuthStore } from '../../stores/auth';
import { i18n } from '../../lib/i18n';

function seed() {
  const s = useRecentsStore.getState();
  s.hydrate('u1');
  s.recordPage({ path: '/scripts', title: 'Scripts' });
  s.recordPage({ path: '/devices/compare?ids=a,b', title: 'Compare devices' });
}

const recentTitles = () =>
  [...document.querySelectorAll('[data-testid="palette-section-recent-pages"] [data-testid="palette-item-title"]')].map(
    (el) => el.textContent,
  );

beforeEach(async () => {
  localStorage.clear();
  useRecentsStore.getState().hydrate(null);
  useUiStore.setState({ isCommandPaletteOpen: false, isShortcutsHelpOpen: false });
  useFeaturesStore.setState({ loaded: false, configOk: false, previewFeatures: [] });
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockReturnValue(new Promise(() => {}));
  await i18n.changeLanguage('en');
});

afterEach(() => vi.clearAllMocks());

describe('CommandPalette — feature maturity', () => {
  it('does not list a recent page under a hidden feature in the empty state', () => {
    seed();
    render(<CommandPalette />);
    act(() => { useUiStore.getState().openCommandPalette(); });
    expect(recentTitles()).toEqual(['Scripts']);
  });

  it('does not match a recent page under a hidden feature while typing', () => {
    seed();
    render(<CommandPalette />);
    act(() => { useUiStore.getState().openCommandPalette(); });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'compare' } });
    expect(screen.queryByText('Compare devices')).toBeNull();
  });

  it('lists that recent page once the server previews the feature', () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['device_compare'] });
    seed();
    render(<CommandPalette />);
    act(() => { useUiStore.getState().openCommandPalette(); });
    expect(recentTitles()).toEqual(['Compare devices', 'Scripts']);
  });

  it('offers a previewed hidden page in search results (the gate context carries previewFeatures)', () => {
    useAuthStore.setState({
      user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: true, permissions: [{ resource: '*', action: '*' }] },
    } as never);
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
    render(<CommandPalette />);
    act(() => { useUiStore.getState().openCommandPalette(); });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'cloud backup' } });
    expect(screen.getByTestId('palette-section-pages').textContent).toContain('Cloud Backup');
  });

  it('drops a quick action whose feature is hidden unless previewed', () => {
    const fixture = [
      ...QUICK_ACTIONS,
      { ...QUICK_ACTIONS[0]!, key: 'action:fixture', feature: 'asset_circuits' as const },
      { ...QUICK_ACTIONS[0]!, key: 'action:beta-fixture', feature: 'dr_plans' as const },
    ];
    const keys = (previewed: readonly string[]) => visibleQuickActions(fixture, previewed).map((a) => a.key);
    expect(keys([])).not.toContain('action:fixture');
    expect(keys([])).toContain('action:beta-fixture');
    expect(keys(['asset_circuits'])).toContain('action:fixture');
    expect(keys([])).toEqual(expect.arrayContaining(QUICK_ACTIONS.map((a) => a.key)));
  });
});

describe('CommandPalette — AI tasks', () => {
  it('finds the AI tasks page once the server says the feature is on', async () => {
    const before = useAuthStore.getState();
    useAuthStore.setState({ user: { ...(before.user ?? {}), permissions: [{ resource: '*', action: '*' }] } as never });
    useFeaturesStore.setState((s) => ({ features: { ...s.features, aiOperatorTasks: true } }));
    render(<CommandPalette />);
    act(() => { useUiStore.getState().openCommandPalette(); });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ai tasks' } });
    expect([...document.querySelectorAll('[data-testid="palette-item-title"]')].map((el) => el.textContent)).toContain('AI Tasks');
    useFeaturesStore.setState((s) => ({ features: { ...s.features, aiOperatorTasks: false } }));
    useAuthStore.setState(before);
  });
});
