import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { KNOWN_TOO_WIDE, KNOWN_WORDS_IN_GERMAN } from './knownTooWide';
import type { KnownWord } from './knownTooWide';
import { IN_GERMAN, LANGUAGE } from './language';
import { measure } from './measure';
import type { Width } from './measure';
import { measureWords } from './measureWords';
import type { WordFault } from './measureWords';
import { COMPOUND, ID } from './names';
import { PAGES, panelOf } from './pages';
import type { PageUnderTest } from './pages';
import { setStage } from './stage';
import type { Stage } from './stage';

/**
 * No page is wider than a phone. Served by `playwright.narrow-windows.config.ts` from the
 * BUILT web application; every answer of the API is made up (stage.ts) and full of long names.
 */

const WINDOWS = [
  { width: 360, height: 740 },
  ...(IN_GERMAN ? [{ width: 768, height: 1024 }, { width: 1024, height: 768 }] : []),
  { width: 1280, height: 800 },
];
/** Letters are not equally wide on every machine, so a known page may differ by this much. */
const SLACK = 8;

/** The path where a person ends up who opens the address. */
const destination = (target: PageUnderTest): string => target.leadsTo ?? new URL(target.path, 'http://127.0.0.1').pathname;

/** Why the page cannot be measured yet, or 'ready'. Nothing here waits for a fixed time. */
async function readiness(page: Page, stage: Stage, target: PageUnderTest): Promise<string> {
  if (stage.pending.size > 0) return `waits for ${[...stage.pending].join(', ')}`;
  const at = new URL(page.url()).pathname;
  if (at !== destination(target)) return `led to ${at}`;
  const asked = stage.asked();
  const state = await page.evaluate(async ({ words, within, dialog, language }) => {
    await document.fonts.ready;
    // Every page comes alive in English and then changes to the language of the person (lib/i18n/index.ts).
    const speaks = document.documentElement.lang;
    // Two frames: what the last answer changed is drawn, and what that asks for is asked.
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const dialogs = [...document.querySelectorAll('[role="dialog"]')];
    if (dialog && dialogs.length === 0) return 'has not opened its dialog';
    if (document.querySelector('astro-island[ssr]')) return 'an island is not alive yet';
    if (speaks !== language) return `still speaks ${speaks}`;
    const scopes = [document.querySelector('main') ?? document.body, ...dialogs];
    const part = within ? [...document.querySelectorAll(within)].filter((el) => el.checkVisibility()) : scopes;
    // What a person can read: not the choices of a closed list, nor what is hidden.
    const text: string[] = [];
    for (const scope of part) {
      const nodes = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      while (nodes.nextNode()) {
        const around = nodes.currentNode.parentElement;
        if (around && !around.closest('option') && around.checkVisibility({ visibilityProperty: true })) text.push(nodes.currentNode.textContent ?? '');
      }
      for (const field of scope.querySelectorAll<HTMLInputElement>('input, textarea')) text.push(field.value);
      for (const choice of scope.querySelectorAll('select')) text.push(...[...choice.selectedOptions].map((option) => option.text));
    }
    const shown = text.join(' ');
    const missing = words.find((word) => !shown.includes(word));
    if (missing !== undefined) return `does not show "${missing}"`;
    const busy = scopes.flatMap((scope) => [...scope.querySelectorAll('[aria-busy="true"], .animate-pulse, .animate-spin')]).find((el) => el.checkVisibility());
    return busy ? `still loads: ${busy.getAttribute('data-testid') ?? busy.getAttribute('class')}` : 'ready';
  }, { words: target.shows, within: target.within, dialog: target.opensDialog === true, language: LANGUAGE });
  if (state !== 'ready') return state;
  return stage.pending.size > 0 || stage.asked() !== asked ? 'asked for more' : 'ready';
}

const widest = (boxes: Width[]): Width => boxes.reduce((a, b) => (b.px > a.px ? b : a), { px: 0, element: '' });

/** `known` is the number of pixels from the list of today's failures. That list may only get shorter. */
function fits(what: string, found: Width, known = 0): void {
  if (known === 0) expect.soft(found.px, `${what} is ${found.px} px too wide: ${found.element}`).toBe(0);
  else if (found.px === 0) expect.soft(found.px, `${what} fits now, take its ${known} px out of knownTooWide.ts`).toBe(known);
  else if (found.px < known - SLACK) expect.soft(found.px, `${what} is only ${found.px} px too wide now, lower its ${known} px in knownTooWide.ts`).toBe(known);
  else expect.soft(found.px, `${what} is ${found.px} px too wide, more than the known ${known}: ${found.element}`).toBeLessThanOrEqual(known + SLACK);
}

/** Each word that does not fit is either new, and fails, or stands in the list. One that fits now has to leave the list. */
function wordsFit(where: string, found: WordFault[], known: readonly KnownWord[]): void {
  const same = (fault: WordFault, entry: KnownWord) => fault.kind === entry.kind && fault.text === entry.text && fault.detail.includes(entry.element);
  expect.soft(found.filter((fault) => !known.some((entry) => same(fault, entry))).map(({ kind, text, detail }) => `${kind}: "${text}", ${detail}`), `${where}: every word has its room`).toEqual([]);
  expect.soft(known.filter((entry) => !found.some((fault) => same(fault, entry))).map(({ kind, text }) => `${kind}: "${text}"`), `${where}: these words fit now, take them out of knownTooWide.ts`).toEqual([]);
}

/** A page that leaves while it is asked says so, instead of breaking the question off. */
const asking = (page: Page, stage: Stage, target: PageUnderTest) =>
  readiness(page, stage, target).catch((error: Error) => `cannot be asked: ${error.message.split('\n')[0]}`);

async function open(page: Page, target: PageUnderTest): Promise<Stage> {
  const stage = await setStage(page, { signedIn: !target.signedOut });
  await page.goto(target.path);
  await expect.poll(() => asking(page, stage, target), { message: `${target.path} is ready`, intervals: [50, 100, 200] }).toBe('ready');
  return stage;
}

for (const size of WINDOWS) {
  test.describe(`${size.width} px`, () => {
    test.use({ viewport: size });
    for (const target of PAGES) {
      test(target.path, async ({ page }) => {
        const stage = await open(page, target);
        let found!: Awaited<ReturnType<typeof measure>>;
        // A part that asks late is measured too, and its address is in the list of `unanswered`.
        await expect.poll(async () => {
          const asked = stage.asked();
          found = await measure(page);
          const state = await asking(page, stage, target);
          return state === 'ready' && stage.asked() !== asked ? 'asked for more' : state;
        }, { message: `${target.path} is still ready after it was measured`, intervals: [50, 100, 200] }).toBe('ready');
        expect(new URL(page.url()).pathname, `${target.path} is still the page that was measured`).toBe(destination(target));
        expect.soft(stage.errors, 'the page threw nothing').toEqual([]);
        // An empty answer leaves a part of the page out, and nobody would know that it was not measured.
        expect.soft([...stage.unanswered], 'every address that the page asked has a made-up answer (answers/)').toEqual([]);
        const known = KNOWN_TOO_WIDE.find((entry) => entry.path === target.path && entry.width === size.width);
        const where = `${target.path} at ${size.width} px`;
        fits(`${where}: the page`, found.page, known?.px);
        fits(`${where}: the top bar`, found.bar);
        fits(`${where}: the open dialog`, widest(found.dialogs), known?.dialog);
        if (IN_GERMAN) wordsFit(where, await measureWords(page), KNOWN_WORDS_IN_GERMAN.filter((entry) => entry.path === target.path && entry.widths.includes(size.width)));
        // A dialog that belongs to the address covers the head, any other one must not.
        if (target.opensDialog) return;
        if (known?.headCut) expect.soft(found.head, `${where}: the title and the first button can be seen now, take headCut out of knownTooWide.ts`).not.toEqual([]);
        // Looked at again before it fails: once in many runs the tabs of a page did not count as seen for a moment. Why was not found.
        else if (found.head.length > 0) await expect.poll(async () => (await measure(page)).head, { message: `${where}: the title and the first button can be seen`, timeout: 2_000 }).toEqual([]);
      });
    }
  });
}

test('the list of known pages names only pages that are opened', () => {
  const opened = new Set(WINDOWS.flatMap(({ width }) => PAGES.map(({ path }) => `${path} ${width}`)));
  const names = KNOWN_TOO_WIDE.map(({ path, width }) => `${path} ${width}`);
  expect(names.filter((name) => !opened.has(name))).toEqual([]);
  expect(new Set(names).size, 'no page is listed twice').toBe(names.length);
  const words = IN_GERMAN ? KNOWN_WORDS_IN_GERMAN.flatMap(({ path, widths }) => widths.map((width) => `${path} ${width}`)) : [];
  expect(words.filter((name) => !opened.has(name))).toEqual([]);
});

test('a word that does not fit is found, and one that does is not', async ({ page }) => {
  await page.setViewportSize(WINDOWS[0]);
  const box = 'display:block;box-sizing:border-box;width:80px;border:0;font:14px/20px sans-serif';
  const word = 'Berechtigungsverwaltung', two = 'Jetzt alle umwandeln';
  await page.setContent(`
    <button style="${box};padding:0;overflow:hidden">A ${word}</button>
    <h2 style="${box};padding:0">B ${word}</h2>
    <button style="${box};padding:0;overflow:hidden" title="C ${word}">C ${word}</button>
    <h2 style="${box};padding:0;overflow-wrap:anywhere">D ${word}</h2>
    <span style="${box};display:inline-block;padding:2px 8px;border:1px solid;border-radius:9px;white-space:nowrap">E ${word}</span>
    <button style="${box};padding:0;height:28px">F ${two}</button>
    <button style="${box};padding:0;min-height:28px">G ${two}</button>
    <button style="${box};padding:0;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:1">H ${two}</button>
    <button style="${box};padding:0;overflow:hidden">K ${word}<span style="position:absolute;width:1px;height:1px;overflow:hidden;white-space:nowrap">for a screen reader</span></button>
    <a href="#" class="rounded-md" style="${box};padding:0;height:28px">M ${two}</a>
    <a href="#" class="rounded-md" style="${box};padding:0;overflow:hidden">N ${word}</a>
    <a href="#" style="${box};padding:0;overflow:hidden">O ${word}</a>
    <button style="${box};padding:0"><span style="overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:1">L ${two}</span></button>
    <div style="position:relative"><button style="${box};padding:0">I</button><div style="position:absolute;inset:0;background:#fff"></div></div>
    <div style="height:60px;overflow:auto"><div style="height:400px"></div><button style="${box};padding:0">J</button></div>`);
  const found = await measureWords(page);
  expect(found.map(({ kind, text }) => `${kind} ${text[0]}`).sort()).toEqual(['covered I', 'cut A', 'cut B', 'cut E', 'cut K', 'cut N', 'two lines F', 'two lines M']);
});

// These look at the guard itself and wait for English words, so the English run is enough.
const inEnglish = IN_GERMAN ? test.skip : test;

// The frame of the pages clips, so a check of the document alone would pass whatever a page does.
inEnglish('a page that a style makes too wide is found, with the element', async ({ page }) => {
  await page.setViewportSize(WINDOWS[0]);
  await open(page, { path: '/settings', shows: ['Custom Fields'] });
  expect((await measure(page)).page.px).toBe(0);
  await page.addStyleTag({ content: '[data-testid="settings-search"] { min-width: 500px !important; }' });
  const found = (await measure(page)).page;
  expect(found.px).toBeGreaterThan(100);
  expect(found.element).toMatch(/^\[data-testid="settings-search"\]/);
});

// The table of the requests scrolls in a frame of its own, and its last column stays in view over the others.
test('the state of a request for privileged access is not under its buttons', async ({ page }) => {
  await page.setViewportSize(WINDOWS.at(-1)!);
  const target = PAGES.find(({ path }) => path === '/pam#requests')!;
  await open(page, target);
  const covered = await page.locator('[data-testid^="pam-request-row-"]').evaluateAll((rows) => rows.map((row) => {
    const state = [...row.querySelectorAll('span')].find((el) => /^(Pending|Approved|Denied|Ausstehend|Genehmigt|Abgelehnt)$/.test(el.textContent ?? ''))!;
    return Math.max(0, Math.round(state.getBoundingClientRect().right - row.querySelector('td:last-child')!.getBoundingClientRect().left));
  }));
  expect(covered).toEqual([0, 0, 0, 0]);
});

// A strip of tabs moves its open tab into view, and the first tab is then outside. Nothing is cut off.
inEnglish('a strip that shows its last tab is not a cut button, a strip that is pushed out is', async ({ page }) => {
  await page.setViewportSize(WINDOWS[0]);
  await open(page, { path: '/alerts/delivery', shows: [COMPOUND] });
  const strip = page.locator('nav:has([data-testid="alerts-tab-alerts"])');
  await strip.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
  expect(await strip.evaluate((el) => el.scrollLeft)).toBeGreaterThan(50);
  expect((await measure(page)).head).toEqual([]);
  await strip.evaluate((el) => { el.scrollLeft = 0; el.style.transform = 'translateX(-60px)'; });
  await expect.poll(async () => (await measure(page)).head.join()).toContain('the first button reaches from -');
});

// The panel of one tab can hold the words of another one, and the path is the same for both.
inEnglish('a tab that is measured while another one is open is found', async ({ page }) => {
  const device = `/devices/${ID.device}`, shows = ['12.4.1'];
  const software = { path: `${device}#software`, shows, within: panelOf('software') };
  const stage = await open(page, software);
  expect(await asking(page, stage, software)).toBe('ready');
  expect(await asking(page, stage, { path: `${device}#scripts`, shows, within: panelOf('scripts') })).toBe('does not show "12.4.1"');
});

// React says #418 for every page that the server and the browser draw differently. One difference is made by this stage itself.
inEnglish('only the week of the timesheet may differ from what the server drew', async ({ page }) => {
  const thrownIn = async (path: string, shows: string[], what: 'text' | 'HTML') => {
    const stage = await open(page, { path, shows });
    stage.errors.length = 0;
    const heard = page.waitForEvent('pageerror');
    // As React does it.
    await page.evaluate((args) => {
      reportError(new Error(`Minified React error #418; visit https://react.dev/errors/418?args[]=${args}&args[]= for the full message`));
    }, what);
    await heard;
    page.removeAllListeners('pageerror');
    return stage.errors.length;
  };
  expect(await thrownIn('/timesheet', ['T-2026-1234567'], 'text')).toBe(0);
  expect(await thrownIn('/timesheet', ['T-2026-1234567'], 'HTML')).toBe(1);
  expect(await thrownIn('/settings', ['Custom Fields'], 'text')).toBe(1);
});

// The sign-in page shows the name of the partner too, so the words alone would take it for the page.
inEnglish('an address that leads to the sign-in page is found', async ({ page }) => {
  const target = { path: '/organizations', shows: [COMPOUND] };
  const stage = await setStage(page, { signedIn: true, refused: true });
  await page.goto(target.path);
  await expect.poll(() => asking(page, stage, target), { intervals: [50, 100, 200] }).toBe('led to /login');
  await expect(page.locator('body')).toContainText(COMPOUND);
  // By its words it is ready.
  await expect.poll(() => asking(page, stage, { ...target, leadsTo: '/login' }), { intervals: [50, 100, 200] }).toBe('ready');
});
