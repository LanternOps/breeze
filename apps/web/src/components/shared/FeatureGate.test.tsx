import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useEffect } from 'react';
import { render, screen } from '@testing-library/react';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import FeatureGate from './FeatureGate';

const fetchMock = vi.mocked(fetchWithAuth);

/** A child that fetches on mount, like a real page body. */
function Fetching({ spy }: { spy: () => void }) {
  useEffect(() => {
    spy();
  }, [spy]);
  return <div data-testid="gated-child">child</div>;
}

describe('FeatureGate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReturnValue(new Promise(() => {}));
    useFeaturesStore.setState({ loaded: false, configOk: false, previewFeatures: [] });
  });

  it('a beta child renders before the store loads, with no /config read', () => {
    const spy = vi.fn();
    render(
      <FeatureGate feature="dr_plans">
        <Fetching spy={spy} />
      </FeatureGate>,
    );
    expect(screen.getByTestId('gated-child')).toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a beta child stays mounted after /config failed', () => {
    useFeaturesStore.setState({ loaded: true, configOk: false, previewFeatures: [] });
    render(
      <FeatureGate feature="dr_plans" mode="page">
        <span data-testid="beta-child" />
      </FeatureGate>,
    );
    expect(screen.getByTestId('beta-child')).toBeTruthy();
    expect(screen.queryByTestId('feature-gate-not-found')).toBeNull();
  });

  it.each(['page', 'section'] as const)(
    'hidden, /config not settled (%s): renders nothing and only requests /config',
    (mode) => {
      // Spy on load(): the store shares one in-flight /config promise, which
      // a never-settling mock would leak from one case into the next.
      const original = useFeaturesStore.getState().load;
      const loadSpy = vi.fn(() => Promise.resolve());
      useFeaturesStore.setState({ load: loadSpy });
      const spy = vi.fn();
      const { container } = render(
        <FeatureGate feature="asset_circuits" mode={mode} fallback={<span>fallback</span>}>
          <Fetching spy={spy} />
        </FeatureGate>,
      );
      expect(container.innerHTML).toBe('');
      expect(spy).not.toHaveBeenCalled();
      expect(loadSpy).toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      useFeaturesStore.setState({ load: original });
    },
  );

  it('hidden, settled, not previewed (page): the not-found panel; the child never mounts', () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    const spy = vi.fn();
    render(
      <FeatureGate feature="asset_circuits" mode="page">
        <Fetching spy={spy} />
      </FeatureGate>,
    );
    const panel = screen.getByTestId('feature-gate-not-found');
    expect(panel.textContent).toContain('Page not found');
    expect(panel.querySelector('a')?.getAttribute('href')).toBe('/');
    expect(screen.queryByTestId('gated-child')).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it('hidden, settled, not previewed (section): the fallback, default null', () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    const spy = vi.fn();
    const { container, rerender } = render(
      <FeatureGate feature="asset_circuits">
        <Fetching spy={spy} />
      </FeatureGate>,
    );
    expect(container.innerHTML).toBe('');
    rerender(
      <FeatureGate feature="asset_circuits" fallback={<span data-testid="fb">fb</span>}>
        <Fetching spy={spy} />
      </FeatureGate>,
    );
    expect(screen.getByTestId('fb')).toBeTruthy();
    expect(spy).not.toHaveBeenCalled();
  });

  it('a failed /config keeps a hidden feature unavailable', () => {
    useFeaturesStore.setState({ loaded: true, configOk: false, previewFeatures: [] });
    const spy = vi.fn();
    render(
      <FeatureGate feature="asset_circuits" mode="page">
        <Fetching spy={spy} />
      </FeatureGate>,
    );
    expect(screen.getByTestId('feature-gate-not-found')).toBeTruthy();
    expect(spy).not.toHaveBeenCalled();
  });

  it('hidden and previewed: renders the child', () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['asset_circuits'] });
    const spy = vi.fn();
    render(
      <FeatureGate feature="asset_circuits" mode="page">
        <Fetching spy={spy} />
      </FeatureGate>,
    );
    expect(screen.getByTestId('gated-child')).toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
