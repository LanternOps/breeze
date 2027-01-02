// One visit: a page with an empty cache and then a second page, with the time until a person can use each of them.
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { PAGES } from '../narrow-windows/pages';
import { NOW } from '../narrow-windows/names';
import { setStage, type Stage } from '../narrow-windows/stage';
// @ts-expect-error: plain JavaScript
import { ADDRESSES } from './addresses.mjs';
import type { Front, Line } from './front';

export const paths = ADDRESSES as Record<string, string>;
/** Where a person goes next. The sign-in leads to the dashboard with a whole new load, the others by a link. */
export const NEXT: Record<string, string> = {
  'sign-in': 'dashboard', dashboard: 'devices', settings: 'tickets', tickets: 'quote', devices: 'device', device: 'tickets', quote: 'dashboard',
};
export type Measured = { usable: number; drawn: number; scripts: number; scriptKB: number; lastScript: number; blocked: number };

const wordsOf = (path: string): string[] => PAGES.find((page) => page.path === path || page.path === `${path}#overview`)!.shows;

export const launch = (front: Front): Promise<Browser> => chromium.launch({
  executablePath: process.env.E2E_CHROMIUM_PATH, args: [`--ignore-certificate-errors-spki-list=${front.spki}`],
});

/** The made-up API and the signed-in person of the other spec, without its `route`, which would switch the cache off. */
async function stageOf(page: Page, front: Front, signedIn: boolean): Promise<Stage> {
  const handlers = new Map<unknown, (route: unknown) => Promise<void>>();
  const stand = new Proxy(page, {
    get(target, name) {
      if (name === 'route') return async (pattern: unknown, handler: (route: unknown) => Promise<void>) => { handlers.set(pattern, handler); };
      // Playwright's clock takes the timers over, and they are measured.
      if (name === 'clock') return { setFixedTime: (at: Date) => target.addInitScript((now) => {
        const Real = Date;
        globalThis.Date = class extends Real {
          constructor(...given: unknown[]) { if (given.length === 0) super(now); else super(...(given as [number])); }
          static override now() { return now; }
        } as DateConstructor;
      }, at.getTime()) };
      const value = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  // tsx names the functions that it hands over with a helper that the page does not have.
  await page.addInitScript('globalThis.__name ??= (made) => made');
  const stage = await setStage(stand, { signedIn });
  page.on('console', (message) => { if (message.type() === 'error') stage.errors.push(`console: ${message.text().slice(0, 200)}`); });
  const api = handlers.get('**/api/v1/**')!;
  front.setApi((method, url) => new Promise((done, fail) => {
    api({
      request: () => ({ url: () => url, method: () => method }),
      fulfill: async ({ status, body }: { status: number; body: string }) => done({ status, body }),
    }).catch(fail);
  }));
  return stage;
}

/** Runs in the page, from its first moment on. */
function watch(): void {
  const blocked: { at: number; over: number }[] = [];
  performance.setResourceTimingBufferSize(10_000);
  new PerformanceObserver((list) => { for (const task of list.getEntries()) blocked.push({ at: task.startTime, over: Math.max(0, task.duration - 50) }); }).observe({ type: 'longtask', buffered: true });
  Object.assign(window, {
    untilUsable: (words: string[], from: number) => new Promise((done) => {
      let drawn = 0;
      const look = () => {
        const main = document.querySelector('main:not([data-before])');
        const text = main?.textContent ?? '';
        const fields = () => [...(main?.querySelectorAll('input, textarea') ?? [])].map((field) => (field as HTMLInputElement).value).join(' ');
        const control = main?.querySelector('astro-island a, astro-island button, astro-island input');
        // Astro takes `ssr` away when it hands an island to React. React has taken a control over when it knows its props.
        const alive = !document.querySelector('astro-island[ssr][client="load"]') && control && Object.keys(control).some((key) => key.startsWith('__reactProps$'));
        if (main && !drawn && text.trim().length > 20) drawn = performance.now();
        const busy = () => [...main!.querySelectorAll('[aria-busy="true"], .animate-pulse, .animate-spin')].some((el) => el.checkVisibility());
        if (!alive || !words.every((word) => text.includes(word) || fields().includes(word)) || busy()) { setTimeout(look, 20); return; }
        const now = performance.now();
        const scripts = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).filter((entry) => entry.name.includes('/_astro/') && entry.name.endsWith('.js') && entry.startTime >= from && entry.responseEnd <= now);
        const loaded = scripts.filter((entry) => entry.transferSize > 0);
        // The long task of this very moment is told only after it.
        setTimeout(() => done({
          usable: now - from, drawn: drawn - from, scripts: loaded.length, scriptKB: loaded.reduce((sum, entry) => sum + entry.encodedBodySize, 0) / 1000,
          lastScript: Math.max(0, ...loaded.map((entry) => entry.responseEnd - from)),
          blocked: blocked.filter(({ at }) => at >= from && at <= now).reduce((sum, { over }) => sum + over, 0),
        }), 100);
      };
      look();
    }),
  });
}
type Watched = Window & { untilUsable: (words: string[], from: number) => Promise<Measured> };

export type Opened = { context: BrowserContext; page: Page; stage: Stage };
export async function openPage(browser: Browser, front: Front, signedIn: boolean, cpu: number): Promise<Opened> {
  const context = await browser.newContext({ locale: 'en-US', timezoneId: 'UTC', viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const stage = await stageOf(page, front, signedIn);
  await page.addInitScript(watch);
  const session = await context.newCDPSession(page);
  await session.send('Emulation.setCPUThrottlingRate', { rate: cpu });
  return { context, page, stage };
}

const usable = (page: Page, path: string, from: number): Promise<Measured> => {
  const late = new Promise<never>((_, fail) => setTimeout(() => fail(new Error(`${path} is not usable after 45 seconds`)), 45_000).unref());
  return Promise.race([page.evaluate(({ words, since }) => (window as unknown as Watched).untilUsable(words, since), { words: wordsOf(path), since: from }), late]);
};

export async function firstPage(opened: Opened, origin: string, name: string): Promise<Measured> {
  await opened.page.goto(origin + paths[name], { waitUntil: 'commit' });
  return usable(opened.page, paths[name]!, 0);
}

/** Everything that the first page still loads when it is usable has to be there, as it is when a person has read it. */
export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
}

export async function secondPage({ page }: Opened, name: string): Promise<Measured> {
  const from = await page.evaluate((to) => {
    document.querySelector('main')!.setAttribute('data-before', '');
    const link = document.body.appendChild(document.createElement('a'));
    link.href = to;
    link.textContent = '.';
    const now = performance.now();
    link.click();
    return now;
  }, paths[name]!);
  return usable(page, paths[name]!, from);
}

export type Visit = { first: Measured; second: Measured; errors: string[]; unanswered: string[] };
export async function visit(browser: Browser, front: Front, line: Line, name: string, cpu = 4): Promise<Visit> {
  const origin = front.origin(line), signedOut = name === 'sign-in';
  let opened = await openPage(browser, front, !signedOut, cpu);
  try {
    const first = await firstPage(opened, origin, name);
    await settle(opened.page);
    const { errors } = opened.stage, unanswered = [...opened.stage.unanswered];
    let second: Measured;
    if (signedOut) {
      // The sign-in ends with a whole load of the dashboard: another page of the same browser, with what the first one kept.
      const page = await opened.context.newPage();
      const stage = await stageOf(page, front, true);
      await page.addInitScript(watch);
      await (await opened.context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: cpu });
      await opened.page.close();
      opened = { context: opened.context, page, stage };
      second = await firstPage(opened, origin, NEXT[name]!);
    } else second = await secondPage(opened, NEXT[name]!);
    return { first, second, errors: [...new Set([...errors, ...opened.stage.errors])], unanswered: [...new Set([...unanswered, ...opened.stage.unanswered])] };
  } finally { await opened.context.close(); }
}
