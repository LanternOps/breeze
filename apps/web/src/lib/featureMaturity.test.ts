import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

vi.mock('../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

// A fixture web path for a hidden key: the shipped manifests list none for the
// web yet, and the rule under test is the lookup, not the manifest contents.
vi.mock('@breeze/shared/featureOwnership', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared/featureOwnership')>();
  return {
    ...actual,
    hiddenFeatureForWebPath: (path: string) =>
      actual.hiddenFeatureForWebPathIn(path, [{ key: 'device_compare', webPaths: ['/devices/compare'] }]),
    AI_TOOL_FEATURE: new Map([['trigger_c2c_sync', 'c2c_backup']]),
  };
});

import { fetchWithAuth } from '../stores/auth';
import { useFeaturesStore } from '../stores/featuresStore';
import {
  isFeatureHiddenForViewer,
  isHrefHidden,
  isToolHiddenForViewer,
  useFeatureAvailable,
  usePreviewFeatures,
} from './featureMaturity';

const fetchMock = vi.mocked(fetchWithAuth);

describe('isFeatureHiddenForViewer', () => {
  it('hides a hidden key unless it is previewed', () => {
    expect(isFeatureHiddenForViewer('asset_circuits', undefined)).toBe(true);
    expect(isFeatureHiddenForViewer('asset_circuits', [])).toBe(true);
    expect(isFeatureHiddenForViewer('asset_circuits', ['c2c_backup'])).toBe(true);
    expect(isFeatureHiddenForViewer('asset_circuits', ['asset_circuits'])).toBe(false);
  });

  it('never hides a beta key', () => {
    expect(isFeatureHiddenForViewer('dr_plans', undefined)).toBe(false);
    expect(isFeatureHiddenForViewer('dr_plans', [])).toBe(false);
  });
});

describe('isHrefHidden', () => {
  it('hides a path under a hidden key, ignoring hash and query', () => {
    expect(isHrefHidden('/devices/compare', [])).toBe(true);
    expect(isHrefHidden('/devices/compare?ids=1,2', undefined)).toBe(true);
    expect(isHrefHidden('/devices/compare#summary', [])).toBe(true);
    expect(isHrefHidden('/devices/compare/x', [])).toBe(true);
  });

  it('shows the path once the key is previewed, and never hides other paths', () => {
    expect(isHrefHidden('/devices/compare', ['device_compare'])).toBe(false);
    expect(isHrefHidden('/devices', [])).toBe(false);
    expect(isHrefHidden('/devices/comparex', [])).toBe(false);
    expect(isHrefHidden('/devices#compare', [])).toBe(false);
  });
});

describe('isToolHiddenForViewer', () => {
  it('hides a hidden feature\'s tool by bare or action-qualified name', () => {
    expect(isToolHiddenForViewer('trigger_c2c_sync', [])).toBe(true);
    expect(isToolHiddenForViewer('trigger_c2c_sync (run/cancel)', undefined)).toBe(true);
    expect(isToolHiddenForViewer('  trigger_c2c_sync ', [])).toBe(true);
  });

  it('shows it once previewed, and never hides unknown or empty names', () => {
    expect(isToolHiddenForViewer('trigger_c2c_sync', ['c2c_backup'])).toBe(false);
    expect(isToolHiddenForViewer('run_script', [])).toBe(false);
    expect(isToolHiddenForViewer('trigger_c2c_syncx', [])).toBe(false);
    expect(isToolHiddenForViewer('', [])).toBe(false);
  });
});

describe('usePreviewFeatures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useFeaturesStore.setState({ loaded: false, configOk: false, previewFeatures: [] });
  });

  it('reads the store without requesting /config', () => {
    useFeaturesStore.setState({ previewFeatures: ['asset_circuits'] });
    const { result } = renderHook(() => usePreviewFeatures());
    expect(result.current).toEqual(['asset_circuits']);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('useFeatureAvailable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReturnValue(new Promise(() => {}));
    useFeaturesStore.setState({ loaded: false, configOk: false, previewFeatures: [] });
  });

  it('a beta key is available and settled without reading /config', () => {
    const { result } = renderHook(() => useFeatureAvailable('dr_plans'));
    expect(result.current).toEqual({ available: true, settled: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a hidden key is unavailable and unsettled while /config loads, and asks for it', () => {
    const { result } = renderHook(() => useFeatureAvailable('asset_circuits'));
    expect(result.current).toEqual({ available: false, settled: false });
    expect(fetchMock).toHaveBeenCalledWith('/config', expect.anything());
  });

  it('a hidden key that is not previewed is unavailable once settled', () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    const { result } = renderHook(() => useFeatureAvailable('asset_circuits'));
    expect(result.current).toEqual({ available: false, settled: true });
  });

  it('a previewed hidden key is available once settled', () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['asset_circuits'] });
    const { result } = renderHook(() => useFeatureAvailable('asset_circuits'));
    expect(result.current).toEqual({ available: true, settled: true });
  });

  it('a failed /config keeps a hidden key unavailable even if the list is somehow set', () => {
    useFeaturesStore.setState({ loaded: true, configOk: false, previewFeatures: ['asset_circuits'] });
    const { result } = renderHook(() => useFeatureAvailable('asset_circuits'));
    expect(result.current).toEqual({ available: false, settled: true });
  });
});
