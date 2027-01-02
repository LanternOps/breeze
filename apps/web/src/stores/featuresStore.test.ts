import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./auth', () => ({
  fetchWithAuth: vi.fn(),
}));

import { fetchWithAuth } from './auth';
import { renderHook, waitFor } from '@testing-library/react';
import { useAiAgentsPolicyDecideGate, useFeaturesStore } from './featuresStore';

const fetchMock = vi.mocked(fetchWithAuth);

const res = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

describe('featuresStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useFeaturesStore.setState({
      features: { billing: false, support: false, aiOperatorTasks: false, aiAgentsSweepAct: false, aiAgentsPolicyDecide: false, toolSources: false, flows: false, preAssignmentEnrollment: false, callerVerification: false, sendingDomains: false, vendorUpdates: false, browserDesktop: false },
      cfAccessLogin: { enabled: false },
      registration: { enabled: false },
      softwarePackages: { uploadsEnabled: true },
      loaded: false,
    });
  });

  // Package uploads gate is deliberately FAIL-OPEN (opposite of registration):
  // a missing field (older API) or unreachable /config must never gray out
  // uploads that would work — worst case the user hits the routes' own 503.
  it('softwarePackages.uploadsEnabled false only when /config says false', async () => {
    fetchMock.mockResolvedValueOnce(res({ softwarePackages: { uploadsEnabled: false } }));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().softwarePackages).toEqual({ uploadsEnabled: false });
  });

  it('softwarePackages.uploadsEnabled stays open when /config omits the field (older API)', async () => {
    fetchMock.mockResolvedValueOnce(res({ features: { billing: true, support: true } }));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().softwarePackages).toEqual({ uploadsEnabled: true });
  });

  it('softwarePackages.uploadsEnabled stays open when /config is unreachable', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new Error('network'));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().softwarePackages).toEqual({ uploadsEnabled: true });
    errSpy.mockRestore();
  });

  it('loads features from /config', async () => {
    fetchMock.mockResolvedValueOnce(
      res({ features: { billing: true, support: true } })
    );
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().features).toEqual({ billing: true, support: true, aiOperatorTasks: false, aiAgentsSweepAct: false, aiAgentsPolicyDecide: false, toolSources: false, flows: false, preAssignmentEnrollment: false, callerVerification: false, sendingDomains: false, vendorUpdates: false, browserDesktop: false });
    expect(useFeaturesStore.getState().loaded).toBe(true);
  });

  it('loads runtime registration flag from /config (#1308)', async () => {
    fetchMock.mockResolvedValueOnce(res({ registration: { enabled: true } }));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().registration).toEqual({ enabled: true });
  });

  it('defaults registration.enabled to false when /config omits it', async () => {
    fetchMock.mockResolvedValueOnce(res({ features: { billing: true, support: true } }));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().registration).toEqual({ enabled: false });
  });

  it('leaves defaults on fetch failure', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new Error('network'));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().features).toEqual({ billing: false, support: false, aiOperatorTasks: false, aiAgentsSweepAct: false, aiAgentsPolicyDecide: false, toolSources: false, flows: false, preAssignmentEnrollment: false, callerVerification: false, sendingDomains: false, vendorUpdates: false, browserDesktop: false });
    expect(useFeaturesStore.getState().loaded).toBe(true);
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('leaves defaults and logs on non-ok response', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(res({}, false, 500));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().features).toEqual({ billing: false, support: false, aiOperatorTasks: false, aiAgentsSweepAct: false, aiAgentsPolicyDecide: false, toolSources: false, flows: false, preAssignmentEnrollment: false, callerVerification: false, sendingDomains: false, vendorUpdates: false, browserDesktop: false });
    expect(useFeaturesStore.getState().loaded).toBe(true);
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('skips fetch once loaded', async () => {
    fetchMock.mockResolvedValueOnce(res({ features: { billing: true, support: false } }));
    await useFeaturesStore.getState().load();
    await useFeaturesStore.getState().load();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // #5216 W01 PR C: the Tool Sources surface authors credentials that reach
  // customer systems, so its gate defaults CLOSED — an older API that does not
  // send the field must hide it, never flash it.
  it('reads features.toolSources from /config and defaults it closed', async () => {
    fetchMock.mockResolvedValueOnce(res({ features: { toolSources: true } }));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().features.toolSources).toBe(true);
  });

  it('reads features.flows from /config and defaults it closed', async () => {
    fetchMock.mockResolvedValueOnce(res({ features: { flows: true } }));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().features.flows).toBe(true);
  });

  it.each([true, false, undefined])('reads sweep act capability %s and defaults closed', async (enabled) => {
    fetchMock.mockResolvedValueOnce(res({ features: { aiAgentsSweepAct: enabled } }));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().features.aiAgentsSweepAct).toBe(enabled === true);
  });

  it.each([
    [true, true],
    [false, false],
    [undefined, false],
    ['true', false],
  ])('reads policy-decide capability %s and defaults closed (#9939)', async (value, expected) => {
    fetchMock.mockResolvedValueOnce(res({ features: { aiAgentsPolicyDecide: value } }));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().features.aiAgentsPolicyDecide).toBe(expected);
  });

  it('shares one /config request between concurrent loads (#9939)', async () => {
    // Every gate hook on a page (the sidebar alone mounts four, the approvals
    // inbox one more) calls load() from its own mount effect, all before the
    // first response lands — each used to fire its own GET /config.
    let resolveFetch: (value: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveFetch = resolve; }));
    const loads = [useFeaturesStore.getState().load(), useFeaturesStore.getState().load(), useFeaturesStore.getState().load()];
    resolveFetch(res({ features: { aiAgentsPolicyDecide: true } }));
    await Promise.all(loads);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(useFeaturesStore.getState().features.aiAgentsPolicyDecide).toBe(true);
    expect(useFeaturesStore.getState().loaded).toBe(true);
  });

  it('useAiAgentsPolicyDecideGate loads /config once and reports the policy-decide flag (#9939)', async () => {
    fetchMock.mockResolvedValueOnce(res({ features: { aiAgentsPolicyDecide: true, aiAgentsSweepAct: false } }));
    const { result } = renderHook(() => useAiAgentsPolicyDecideGate());
    expect(result.current).toEqual({ enabled: false, loaded: false });

    await waitFor(() => expect(result.current).toEqual({ enabled: true, loaded: true }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/config', { method: 'GET' });
  });

  it('coerces missing fields to false', async () => {
    fetchMock.mockResolvedValueOnce(res({}));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().features).toEqual({ billing: false, support: false, aiOperatorTasks: false, aiAgentsSweepAct: false, aiAgentsPolicyDecide: false, toolSources: false, flows: false, preAssignmentEnrollment: false, callerVerification: false, sendingDomains: false, vendorUpdates: false, browserDesktop: false });
  });
});

describe('preAssignmentEnrollment', () => {
  it('reads the platform flag from /config and defaults closed', async () => {
    useFeaturesStore.setState({ loaded: false });
    fetchMock.mockResolvedValueOnce(res({ features: { preAssignmentEnrollment: true } }));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().features.preAssignmentEnrollment).toBe(true);

    useFeaturesStore.setState({ loaded: false });
    fetchMock.mockResolvedValueOnce(res({ features: { preAssignmentEnrollment: 'yes' } }));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().features.preAssignmentEnrollment).toBe(false);
  });
});

describe('sendingDomains (#9949)', () => {
  it('reads the flag from /config and defaults closed', async () => {
    useFeaturesStore.setState({ loaded: false });
    fetchMock.mockResolvedValueOnce(res({ features: { sendingDomains: true } }));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().features.sendingDomains).toBe(true);

    useFeaturesStore.setState({ loaded: false });
    fetchMock.mockResolvedValueOnce(res({ features: { sendingDomains: 'yes' } }));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().features.sendingDomains).toBe(false);
  });
});

describe('configOk (#9949)', () => {
  it('is true only after /config answered', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    useFeaturesStore.setState({ loaded: false, configOk: false });
    fetchMock.mockResolvedValueOnce(res({}, false, 502));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState()).toMatchObject({ loaded: true, configOk: false });

    // A failed re-read after a good one must not keep the old configOk.
    useFeaturesStore.setState({ loaded: false, configOk: true });
    fetchMock.mockRejectedValueOnce(new Error('network'));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState()).toMatchObject({ loaded: true, configOk: false });

    useFeaturesStore.setState({ loaded: false, configOk: false });
    fetchMock.mockResolvedValueOnce(res({}));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState()).toMatchObject({ loaded: true, configOk: true });
    errSpy.mockRestore();
  });
});

describe('load() de-duplication (#9949)', () => {
  it('concurrent callers share one /config request', async () => {
    vi.clearAllMocks();
    useFeaturesStore.setState({ loaded: false });
    let resolve!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((r) => { resolve = r; }));
    const first = useFeaturesStore.getState().load();
    const second = useFeaturesStore.getState().load();
    resolve(res({ features: { sendingDomains: true } }));
    await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(useFeaturesStore.getState().features.sendingDomains).toBe(true);
  });

  it('a load after a settled one is reset fetches again', async () => {
    vi.clearAllMocks();
    useFeaturesStore.setState({ loaded: false });
    fetchMock.mockResolvedValueOnce(res({}));
    await useFeaturesStore.getState().load();
    useFeaturesStore.setState({ loaded: false });
    fetchMock.mockResolvedValueOnce(res({}));
    await useFeaturesStore.getState().load();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('reload()', () => {
  const pending = () => {
    let settle!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((r) => { settle = r; }));
    return (r: Response) => settle(r);
  };
  const { load, reload } = useFeaturesStore.getState();

  beforeEach(async () => {
    fetchMock.mockReset();
    useFeaturesStore.setState({ loaded: false, configOk: false });
    fetchMock.mockResolvedValueOnce(res({ features: { flows: true } }));
    await load();
    fetchMock.mockClear();
  });

  it('reads again after a settled read, and never says meanwhile that nothing is known or on', async () => {
    const answer = pending();
    const seen: Array<[boolean, boolean, boolean]> = [];
    const stop = useFeaturesStore.subscribe((s) => seen.push([s.loaded, s.configOk, s.features.flows]));
    const done = reload();
    expect(useFeaturesStore.getState()).toMatchObject({ loaded: true, reloading: true });
    answer(res({ features: { flows: true, billing: true } }));
    await done;
    stop();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seen.every(([loaded, ok, flows]) => loaded && ok && flows)).toBe(true);
    expect(useFeaturesStore.getState()).toMatchObject({ loaded: true, configOk: true, reloading: false });
    expect(useFeaturesStore.getState().features.billing).toBe(true);
  });

  it('two calls at once lead to one request, and both wait for its answer', async () => {
    const answer = pending();
    const both = Promise.all([reload(), reload()]);
    answer(res({ features: { flows: false } }));
    await both;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(useFeaturesStore.getState().features.flows).toBe(false);
  });

  it('joins a first read that has not answered yet, so no older answer can come after it', async () => {
    useFeaturesStore.setState({ loaded: false });
    const answer = pending();
    const first = load();
    const again = reload();
    answer(res({ features: { billing: true } }));
    await Promise.all([first, again]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(useFeaturesStore.getState().features.billing).toBe(true);
    expect(useFeaturesStore.getState().reloading).toBe(false);
  });

  it('a reload that fails keeps the features it had and says that the read failed', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(res({}, false, 503));
    await reload();
    expect(useFeaturesStore.getState()).toMatchObject({ loaded: true, configOk: false, reloading: false });
    expect(useFeaturesStore.getState().features.flows).toBe(true);
    errSpy.mockRestore();
  });
});

describe('featuresStore mcpOAuth', () => {
  it.each([[true, true], [false, false], [undefined, undefined], ['true', undefined]])('%s from /config reads as %s', async (said, read) => {
    fetchMock.mockResolvedValueOnce(res({ features: { mcpOAuth: said } }));
    await useFeaturesStore.getState().reload();
    expect(useFeaturesStore.getState().features.mcpOAuth).toBe(read);
  });
});

describe('featuresStore browserDesktop (#9557)', () => {
  it('defaults browserDesktop to false and keeps it false when /config fails', async () => {
    expect(useFeaturesStore.getState().features.browserDesktop).toBe(false);
    useFeaturesStore.setState({ loaded: false, configOk: false });
    fetchMock.mockResolvedValueOnce(res({}, false, 500));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().features.browserDesktop).toBe(false);
    useFeaturesStore.setState({ loaded: false, configOk: false });
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().features.browserDesktop).toBe(false);
  });

  it('reads browserDesktop true from /config, and only for an exact boolean true', async () => {
    for (const [payload, expected] of [[{ browserDesktop: true }, true], [{ browserDesktop: 'true' }, false], [{}, false]] as const) {
      useFeaturesStore.setState({ loaded: false, configOk: false });
      fetchMock.mockResolvedValueOnce(res({ features: payload }));
      await useFeaturesStore.getState().load();
      expect(useFeaturesStore.getState().features.browserDesktop).toBe(expected);
    }
  });
});

describe('featuresStore vendorUpdates (#11249)', () => {
  it('is true only for an exact boolean true, and closed otherwise', async () => {
    for (const [payload, expected] of [[{ vendorUpdates: true }, true], [{ vendorUpdates: 'true' }, false], [{}, false]] as const) {
      useFeaturesStore.setState({ loaded: false, configOk: false });
      fetchMock.mockResolvedValueOnce(res({ features: payload }));
      await useFeaturesStore.getState().load();
      expect(useFeaturesStore.getState().features.vendorUpdates).toBe(expected);
    }
  });
});

describe('featuresStore previewFeatures (feature maturity registry)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useFeaturesStore.setState({ loaded: false, configOk: false, previewFeatures: [] });
  });

  it('defaults to an empty list', () => {
    expect(useFeaturesStore.getInitialState().previewFeatures).toEqual([]);
  });

  it('reads the hidden keys the server previews from /config', async () => {
    fetchMock.mockResolvedValueOnce(res({ previewFeatures: ['asset_circuits', 'c2c_backup'] }));
    await useFeaturesStore.getState().load();
    // The effective list is in registry order; the server's own list keeps its order.
    expect(useFeaturesStore.getState().previewFeatures).toEqual(['c2c_backup', 'asset_circuits']);
    expect(useFeaturesStore.getState().serverPreviewFeatures).toEqual(['asset_circuits', 'c2c_backup']);
  });

  it('drops unknown, beta and non-string entries', async () => {
    fetchMock.mockResolvedValueOnce(
      res({ previewFeatures: ['asset_circuits', 'dr_plans', 'not_a_key', 42, null, 'toString'] }),
    );
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().previewFeatures).toEqual(['asset_circuits']);
  });

  it('a non-array field leaves the list empty', async () => {
    fetchMock.mockResolvedValueOnce(res({ previewFeatures: 'asset_circuits' }));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().previewFeatures).toEqual([]);
  });

  it('an older payload without the field leaves the list empty', async () => {
    fetchMock.mockResolvedValueOnce(res({ features: { flows: true } }));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().previewFeatures).toEqual([]);
    expect(useFeaturesStore.getState().configOk).toBe(true);
  });

  it('a failed /config leaves the list empty and configOk false', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new Error('network'));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().previewFeatures).toEqual([]);
    expect(useFeaturesStore.getState().configOk).toBe(false);
    errSpy.mockRestore();
  });

  it('a non-ok /config leaves the list empty', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(res({ previewFeatures: ['asset_circuits'] }, false, 503));
    await useFeaturesStore.getState().load();
    expect(useFeaturesStore.getState().previewFeatures).toEqual([]);
    errSpy.mockRestore();
  });
});
