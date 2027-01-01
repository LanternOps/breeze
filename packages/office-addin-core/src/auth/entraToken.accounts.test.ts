/** Which Microsoft account the add-in asks: the chosen one, not the first one known. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const A = { homeAccountId: 'a', username: 'a@example.com' };
const B = { homeAccountId: 'b', username: 'b@example.com' };
const configs: { system?: object }[] = [];
const pca = {
  initialize: vi.fn(async () => {}),
  getAllAccounts: vi.fn(() => [A, B]),
  getActiveAccount: vi.fn((): unknown => null),
  setActiveAccount: vi.fn(),
  acquireTokenSilent: vi.fn(async (r: { account: typeof A }) => ({ accessToken: `silent-${r.account.homeAccountId}` })),
  acquireTokenPopup: vi.fn(async (_r: unknown) => ({ accessToken: 'popup-b', account: B })),
  clearCache: vi.fn(async (_r?: unknown) => {}),
};
vi.mock('@azure/msal-browser', () => ({
  PublicClientApplication: class {
    constructor(config: { system?: object }) {
      configs.push(config);
      return pca;
    }
  },
  CacheLookupPolicy: { AccessTokenAndRefreshToken: 2 },
}));

async function load() {
  vi.resetModules();
  return import('./entraToken');
}
const sso = vi.fn(async () => 'sso-a');

beforeEach(() => {
  vi.clearAllMocks();
  pca.getActiveAccount.mockReturnValue(null);
  pca.setActiveAccount.mockImplementation((a: unknown) => {
    pca.getActiveAccount.mockReturnValue(a);
  });
  vi.stubGlobal('OfficeRuntime', { auth: { getAccessToken: sso } });
});

describe('the Microsoft account', () => {
  it('"Use another account" always shows the choice', async () => {
    const m = await load();
    await expect(m.getEntraTokenChooseAccount()).resolves.toBe('popup-b');
    expect(pca.acquireTokenPopup.mock.calls[0]![0]).toMatchObject({ prompt: 'select_account' });
    expect(pca.acquireTokenSilent).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
  });

  it('after a choice, silent and interactive stay with the chosen account, also after a reload', async () => {
    await (await load()).getEntraTokenChooseAccount();
    const m = await load();
    await expect(m.getEntraTokenSilent()).resolves.toBe('silent-b');
    await expect(m.getEntraTokenInteractive()).resolves.toBe('silent-b');
    expect(sso).not.toHaveBeenCalled();
  });

  it('reads the answer from the popup itself: there is no redirect bridge page', async () => {
    await (await load()).getEntraTokenChooseAccount();
    expect(configs.at(-1)!.system).toMatchObject({ enableLegacyPolling: true });
  });

  it('a failed load of MSAL is tried again at the next click', async () => {
    pca.initialize.mockRejectedValueOnce(new Error('offline'));
    const m = await load();
    await expect(m.getEntraTokenChooseAccount()).rejects.toThrow('offline');
    await expect(m.getEntraTokenChooseAccount()).resolves.toBe('popup-b');
  });

  it('a cancelled choice changes nothing', async () => {
    const m = await load();
    pca.acquireTokenPopup.mockRejectedValueOnce(Object.assign(new Error('x'), { errorCode: 'user_cancelled' }));
    await expect(m.getEntraTokenChooseAccount()).rejects.toThrow();
    await expect(m.getEntraTokenSilent()).resolves.toBe('sso-a');
  });

  it('the silent way never opens a window', async () => {
    const m = await load();
    await m.getEntraTokenChooseAccount();
    pca.acquireTokenPopup.mockClear();
    pca.acquireTokenSilent.mockRejectedValueOnce(new Error('interaction_required'));
    await expect(m.getEntraTokenSilent()).rejects.toThrow('interaction_required');
    expect(pca.acquireTokenPopup).not.toHaveBeenCalled();
  });

  it('after forgetting, the add-in starts with the Office account again and the cache is empty', async () => {
    const m = await load();
    await m.getEntraTokenChooseAccount();
    await m.forgetEntraAccounts();
    expect(pca.clearCache).toHaveBeenCalledTimes(1);
    await expect(m.getEntraTokenSilent()).resolves.toBe('sso-a');
  });
});

describe('entraFailureMessage', () => {
  it.each([
    ['popup_window_error', /blocked the Microsoft sign-in popup/],
    ['empty_window_error', /blocked the Microsoft sign-in popup/],
    ['user_cancelled', /cancelled/],
    ['something_else', null],
  ])('%s', async (errorCode, pattern) => {
    const m = await load();
    const text = m.entraFailureMessage({ errorCode });
    if (pattern) expect(text).toMatch(pattern);
    else expect(text).toBeNull();
  });

  it('the log line holds the code and never the message', async () => {
    const m = await load();
    const err = Object.assign(new Error('https://login.example.com/#code=secret'), { errorCode: 'hash_empty_error' });
    expect(JSON.stringify(m.entraErrorForLog(err))).toContain('hash_empty_error');
    expect(JSON.stringify(m.entraErrorForLog(err))).not.toContain('secret');
  });

  it('a choice that is taken back leaves the former account, and no trace of the chosen one', async () => {
    const m = await load();
    sessionStorage.clear();
    pca.getAllAccounts.mockReturnValueOnce([A]);
    const putBack = m.holdEntraAccount();
    await m.getEntraTokenChooseAccount();
    pca.getAllAccounts.mockReturnValueOnce([A, B]);
    await putBack();
    expect(pca.clearCache).toHaveBeenCalledWith({ account: B });
    expect(pca.clearCache).toHaveBeenCalledTimes(1);
    expect(pca.getActiveAccount()).toBeNull();
    await expect(m.getEntraTokenSilent()).resolves.toBe('sso-a'); // the Office account again
  });
});
