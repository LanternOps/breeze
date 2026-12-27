import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

const navigate = vi.hoisted(() => vi.fn<() => Promise<void>>());
const session = vi.hoisted(() => ({ refresh: Promise.resolve() }));
const org = vi.hoisted(() => ({ selectOrganization: vi.fn(), recordRecentOrg: vi.fn(), selectAllOrgs: vi.fn() }));
vi.mock('astro:transitions/client', () => ({ navigate }));
vi.mock('../stores/auth', () => ({ waitForPendingRefresh: () => session.refresh }));
vi.mock('../stores/orgStore', () => ({ useOrgStore: { getState: () => org } }));
vi.mock('../components/shared/Toast', () => ({ showToast: vi.fn() }));

import { navigateTo } from './navigation';
import { applyOrgSwitch } from './orgSwitch';
import { confirmLeave, guardUnsavedWork } from './unsavedWork';

const after = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); });

/** What the router sends as it starts to load the next page. */
function routerStarts(signal?: AbortSignal): Event {
  const event = Object.assign(new Event('astro:before-preparation', { cancelable: true }), { signal });
  document.dispatchEvent(event);
  return event;
}
/** Whether the browser would show its own prompt. */
function browserAsks(): boolean {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

/** How long a Leave stays good (`unsavedWork.ts`: 1 s for one that no navigation follows). */
describe('a confirmed Leave', () => {
  let confirm: MockInstance<typeof window.confirm>;
  let release: () => void;

  const expectToAskAgain = () => {
    vi.advanceTimersByTime(5000);
    confirm.mockClear().mockReturnValue(false);
    expect(confirmLeave()).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    history.pushState({ index: 1 }, '', '/scripts/new');
    session.refresh = Promise.resolve();
    navigate.mockReset().mockResolvedValue(undefined);
    confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    release = guardUnsavedWork({ dirty: () => true, question: () => 'Leave?' });
  });
  afterEach(() => {
    release();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const clickLink = (href: string) => {
    const link = document.createElement('a');
    link.href = href;
    document.body.append(link);
    link.addEventListener('click', (event) => event.preventDefault());
    link.click();
    link.remove();
  };

  // Chromium raises `beforeunload` for such a click as well, although the page stays.
  describe.each(['mailto:a@b.example', 'tel:+15550100'])('is not needed for %s, which stays on the page', (href) => {
    it('neither the page nor the browser asks, and closing the tab after it does ask', () => {
      clickLink(href);
      expect(browserAsks()).toBe(false);
      expect(confirm).not.toHaveBeenCalled();
      expect(browserAsks()).toBe(true);
    });

    it('the browser asks again a moment later when the click raised nothing', () => {
      clickLink(href);
      vi.advanceTimersByTime(1000);
      expect(browserAsks()).toBe(true);
    });

    it('a link to another page right after it is asked about, by the page and by the browser', () => {
      confirm.mockReturnValue(false);
      clickLink(href);
      clickLink('/devices');
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(browserAsks()).toBe(true);
    });

    it('any other navigation right after it is asked about', () => {
      confirm.mockReturnValue(false);
      clickLink(href);
      expect(routerStarts().defaultPrevented).toBe(true);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(browserAsks()).toBe(true);
    });
  });

  it('is good for an organization switch that first waits for the session', async () => {
    session.refresh = after(3000);
    const done = applyOrgSwitch('org-b', 'Switched');
    await vi.advanceTimersByTimeAsync(3000);
    await done;
    expect(org.selectOrganization).toHaveBeenCalledWith('org-b');
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('is good for a slow navigation that ends in a full page load', async () => {
    navigate.mockImplementation(async () => {
      await after(3000);
      routerStarts();
      await after(3000);
      expect(browserAsks()).toBe(false);
    });
    const done = navigateTo('/devices');
    await vi.advanceTimersByTimeAsync(6000);
    await done;
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('asks again when the navigation was stopped and the page is still here', () => {
    const navigation = new AbortController();
    confirmLeave();
    expect(routerStarts(navigation.signal).defaultPrevented).toBe(false);
    navigation.abort();
    expectToAskAgain();
  });

  it('asks again when the full load was a download', () => {
    confirmLeave();
    routerStarts();
    expect(browserAsks()).toBe(false);
    expectToAskAgain();
  });

  it('asks again on a page that the browser restored', () => {
    confirmLeave();
    routerStarts();
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    confirm.mockClear().mockReturnValue(false);
    expect(confirmLeave()).toBe(false);
  });

  it('asks again when navigateTo ended without a new page', async () => {
    await navigateTo('/devices');
    expectToAskAgain();
  });
});

describe('two parts of the page with unsaved work', () => {
  it('asks once for both, and still asks when only one of them was saved', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    let first = true;
    const releases = [
      guardUnsavedWork({ dirty: () => first, question: () => 'First?' }),
      guardUnsavedWork({ dirty: () => true, question: () => 'Second?' }),
    ];
    expect(confirmLeave()).toBe(false);
    first = false;
    expect(confirmLeave()).toBe(false);
    expect(confirm.mock.calls).toEqual([['First?'], ['Second?']]);
    releases.forEach((release) => release());
    expect(confirmLeave()).toBe(true);
    confirm.mockRestore();
  });
});
