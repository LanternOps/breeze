import { expect, test as base } from '@playwright/test';
import type { Page } from '@playwright/test';
import { compare, judge } from './judge';
import type { Found } from './judge';
import { KNOWN_REFUSED_READS } from './knownRefusedReads';
import { IN_GERMAN, LANGUAGE } from './language';
import { look } from './look';
import type { Look } from './look';
import { ID, NOW } from './names';
import { PAGES } from './pages';
import type { PageUnderTest } from './pages';
import { readsIn, RefusingServer } from './refusingServer';
import type { Read, Refusal, Way } from './refusingServer';
import { signIn } from './stage';

/**
 * A page says what is true after one of its reads was refused. Each page is opened once with every answer, which
 * also tells its reads, and then once for each read with that one refused. Served by `refused-reads.config.ts`.
 */

const AT_NIGHT = process.env.REFUSED_READS === 'night';
const WAYS: readonly Way[] = AT_NIGHT ? ['500', 'html', '403', 'hang'] : ['500', 'html'];

const device = `/devices/${ID.device}`, organization = `/organizations/${ID.org}`;
const ON_EACH_PULL_REQUEST = [
  '/', '/devices', `${device}#overview`, `${device}#hardware`, `${device}#details`, `${organization}#overview`, `${organization}#service`,
  '/alerts/monitors', '/tickets', `/tickets/${ID.ticket}`, '/billing/invoices', `/configuration-policies/${ID.policy}`, '/settings/custom-fields', '/profile',
];
const OPENED = AT_NIGHT ? PAGES : PAGES.filter(({ path }) => ON_EACH_PULL_REQUEST.includes(path));

/** The one page whose reads of its frame are refused as well. */
const WITH_FRAME = '/';
/** No answer fills this page, so what it reads is what the frame around every page reads. */
const ONLY_FRAME = '/settings';
/** Pages that live on an answer which the frame asks for in the same words, so they cannot be told apart. */
const SHARED_WITH_FRAME: Record<string, readonly string[]> = { '/settings/partner': ['GET /orgs/partners/me'] };

/** So long nothing may change before a page is judged. A loading part draws nothing for its first 300 ms (useDelayedFlag.ts). */
const QUIET = 500;
/** So long a loading sign may stand while nothing else happens. */
const PATIENCE = 4_000;
/** A little more than the 30 seconds after which the application gives a request up. */
const TIME_LIMIT = 31_000;

type Opened = { look: Look; addresses: string[]; refusals: number };

class Visit {
  private way: Way = '500';
  constructor(private readonly page: Page, private readonly server: RefusingServer, private readonly origin: string) {}

  /** The same page in the same browser each time: what it has loaded once stays in the cache. */
  async prepare(target: PageUnderTest, way: Way): Promise<void> {
    const { page } = this;
    this.way = way;
    // The date stands still at the day of the answers. Timers run on, and can be sent ahead when a read hangs.
    if (way === 'hang') await page.clock.install({ time: new Date(NOW) });
    await page.clock.setFixedTime(new Date(NOW));
    await page.addInitScript(() => {
      if (location.protocol === 'about:') return;
      localStorage.clear();
      sessionStorage.clear();
      // The browser's own is not moved by Playwright's clock.
      AbortSignal.timeout = (ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException('signal timed out', 'TimeoutError')), ms);
        return controller.signal;
      };
    });
    await signIn(page, !target.signedOut);
    // The live event socket opens and stays silent.
    await page.routeWebSocket(/.*/, () => {});
  }

  async open(target: PageUnderTest, refusal: Refusal | null): Promise<Opened> {
    // The page before this one ends first, and its requests with it.
    await this.page.goto('about:blank');
    this.server.begin(refusal);
    await this.page.goto(this.origin + target.path, { waitUntil: 'commit' });
    const words = refusal ? [] : target.shows;
    let now = await this.settled(words, this.way === 'hang' ? QUIET : PATIENCE);
    // Also when every read is answered: what passes with the time alone is no sign of a failure. The second time
    // is for a page that asks once more by itself.
    for (let round = 0; this.way === 'hang' && round < 2 && (round === 0 || now.loads); round += 1) {
      await this.page.clock.fastForward(TIME_LIMIT);
      now = await this.settled(words, round === 0 ? QUIET : PATIENCE);
    }
    return { look: now, addresses: [...this.server.addresses], refusals: this.server.refusals };
  }

  /** The page once nothing on it changes any more. `words` have to be there first. */
  private async settled(words: readonly string[], patience: number): Promise<Look> {
    const deadline = Date.now() + 20_000;
    let last = '', since = Date.now(), same = 0, why = 'was not looked at';
    while (Date.now() < deadline) {
      // A page that leaves while it is asked breaks the question off.
      const now = await look(this.page, LANGUAGE).catch(() => null);
      const state = JSON.stringify([now, this.server.asked]);
      const missing = now && words.find((word) => !now.says.includes(word));
      why = !now ? 'cannot be asked' : this.server.pending > 0 ? 'waits for an answer' : now.notYet ?? (missing ? `does not show "${missing}"` : state !== last ? 'still changes' : '');
      same = why ? 0 : same + 1;
      if (why || !now) since = Date.now();
      // Three looks as well: on a busy machine the time alone can pass between two of them.
      else if (same >= 3 && Date.now() - since >= (now.loads ? patience : QUIET)) return now;
      last = state;
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error(`${this.page.url()} does not come to rest: it ${why}`);
  }
}

const test = base.extend<{ visit: Visit }, { server: { server: RefusingServer; origin: string }; frame: Set<string> }>({
  // eslint-disable-next-line no-empty-pattern
  server: [async ({}, use) => {
    const server = new RefusingServer();
    await use({ server, origin: await server.start() });
    await server.stop();
  }, { scope: 'worker' }],
  frame: [async ({ browser, server }, use) => {
    const context = await browser.newContext(), visit = new Visit(await context.newPage(), server.server, server.origin);
    const target = PAGES.find(({ path }) => path === ONLY_FRAME)!;
    await visit.prepare(target, '500');
    const { addresses } = await visit.open(target, null);
    await context.close();
    await use(new Set(addresses));
  }, { scope: 'worker' }],
  visit: async ({ page, server }, use) => use(new Visit(page, server.server, server.origin)),
});

for (const way of WAYS) {
  test.describe(way, () => {
    for (const target of OPENED) {
      test(target.path, async ({ page, visit, frame }, testInfo) => {
        await visit.prepare(target, way);
        const whole = await visit.open(target, null);
        const again = await visit.open(target, null);
        expect(judge('', whole.look, again.look).map(({ fault }) => fault), `${target.path} is the same twice and without a fault when every read is answered`).toEqual(['silent']);
        const found: Found[] = [];
        const isOwn = (address: string) => target.path === WITH_FRAME || !frame.has(address) || (SHARED_WITH_FRAME[target.path] ?? []).includes(address);
        const reads: Read[] = readsIn([...whole.addresses, ...again.addresses].filter(isOwn));
        for (const read of reads) {
          const after = await visit.open(target, { read, way });
          expect.soft(after.refusals, `${target.path} asked for ${read.name} again, so it could be refused`).toBeGreaterThan(0);
          const faults = judge(read.name, whole.look, after.look);
          found.push(...faults);
          if (compare(target.path, way, [read.name], faults, KNOWN_REFUSED_READS).fresh.length > 0) {
            await testInfo.attach(`${read.name} refused (${way})`, { body: await page.screenshot(), contentType: 'image/png' });
          }
        }
        const { fresh, gone } = compare(target.path, way, reads.map(({ name }) => name), found, KNOWN_REFUSED_READS);
        expect.soft(fresh, 'after a refused read the page says what is true').toEqual([]);
        expect.soft(gone, 'these lines are no longer true, take them out of knownRefusedReads.ts').toEqual([]);
      });
    }
  });
}

test('the list names only pages that are opened, each fault once, and a reason', () => {
  const paths = new Set(PAGES.map(({ path }) => path));
  expect(ON_EACH_PULL_REQUEST.filter((path) => !paths.has(path)), 'these are not in pages.ts').toEqual([]);
  const named = KNOWN_REFUSED_READS.flatMap(({ read, fault, on, ways }) => on.flatMap((path) => ways.map((way) => ({ path, name: `${path} ${read} ${way} ${fault}` }))));
  expect(named.filter(({ path }) => !paths.has(path))).toEqual([]);
  const names = named.map(({ name }) => name);
  expect(names.filter((name, at) => names.indexOf(name) !== at), 'no fault is listed twice').toEqual([]);
  expect(KNOWN_REFUSED_READS.filter(({ why }) => !why.trim()).map(({ read }) => read)).toEqual([]);
});

/** What the guard says about a page that had this content with every answer, and has the other one after a refusal. */
const verdict = async (page: Page, whole: string, after: string): Promise<string[]> => {
  const seen: Look[] = [];
  for (const content of [whole, after]) {
    await page.setContent(`<html lang="en"><body><nav>Devices</nav><main>${content}</main></body></html>`);
    seen.push(await look(page, 'en'));
  }
  return judge('GET /devices', seen[0]!, seen[1]!).map(({ fault }) => fault);
};

test('each fault of a page is found, and a page that says what happened has none', async ({ page }) => {
  const whole = '<h1>Devices</h1><p>harbour-03</p>';
  expect(await verdict(page, whole, '<h1>Devices</h1><p role="alert">The devices could not be loaded.</p><button>Retry</button>')).toEqual([]);
  expect(await verdict(page, whole, whole)).toEqual(['silent']);
  expect(await verdict(page, whole, '')).toEqual(['blank']);
  // The title alone is no page.
  expect(await verdict(page, whole, '<div data-frame="notices">All organizations</div><h1>Devices</h1>')).toEqual(['blank']);
  for (const sign of ['<div class="animate-pulse">&nbsp;</div>', '<svg class="animate-spin" width="9" height="9"></svg>', '<p aria-busy="true">Wait</p>', '<p>Loading devices…</p>', '<p>Checking your access...</p>', '<p>Geräte werden geladen…</p>', '<p>Prüfung läuft…</p>']) {
    expect(await verdict(page, whole, `<h1>Devices</h1><p>12 devices</p>${sign}`), sign).toEqual(['loads for ever']);
  }
  for (const [text, fault] of [
    [`Unexpected token '&lt;', "&lt;!doctype" is not valid JSON`, 'Unexpected token'], ['Request timed out after 30s', 'timed out after'],
    ['Request failed (500)', 'Request failed ('], ['undefined devices', 'undefined'], ['[object Object]', '[object'],
  ]) expect(await verdict(page, whole, `<h1>Devices</h1><p>${text}</p>`), text).toEqual([fault]);
  // What nobody sees does not count, and what stands in a field does.
  expect(await verdict(page, whole, `${whole}<p hidden>undefined</p><div class="animate-spin" style="display:none">x</div>`)).toEqual(['silent']);
  expect(await verdict(page, whole, '<h1>Devices</h1><label>Name <input value="undefined"></label>')).toEqual(['undefined']);
});

test('a line of the list that is no longer true has to leave it', () => {
  const list = [
    { read: 'GET /a', fault: 'silent', on: ['/x'], ways: ['500'], why: 'made up' }, { read: 'GET /b', fault: 'silent', on: ['/x'], ways: ['500'], why: 'made up' },
  ] as const;
  const silent = (read: string): Found => ({ read, fault: 'silent', detail: 'nothing changed' });
  expect(compare('/x', '500', ['GET /a', 'GET /b'], [silent('GET /a'), silent('GET /b')], list)).toEqual({ fresh: [], gone: [] });
  expect(compare('/x', '500', ['GET /a', 'GET /b'], [], list).gone).toEqual(['/x, GET /a (500): "silent"', '/x, GET /b (500): "silent"']);
  expect(compare('/x', '500', ['GET /b'], [silent('GET /b')], list).gone).toEqual(['/x, GET /a (500): "silent", and the page does not ask for it any more']);
  // Another fault, another way and another page are not in the list.
  expect(compare('/x', '500', ['GET /a'], [{ read: 'GET /a', fault: 'blank', detail: 'blank' }], list).fresh).toEqual(['/x, when GET /a is refused (500): blank']);
  expect(compare('/x', 'html', ['GET /a'], [silent('GET /a')], list).fresh).toHaveLength(1);
  expect(compare('/y', '500', ['GET /a'], [silent('GET /a')], list).fresh).toHaveLength(1);
});

test('a page that asks one path in two ways has two reads', () => {
  expect(readsIn(['GET /a?page=1&state=ended', 'GET /a?page=1&state=active', 'GET /b?page=1']).map(({ name }) => name)).toEqual(['GET /a?state=active', 'GET /a?state=ended', 'GET /b']);
});
