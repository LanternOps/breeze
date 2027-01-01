import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { KNOWN_TOO_WIDE } from './knownTooWide';
import { measure } from './measure';
import type { Width } from './measure';
import { PAGES } from './pages';
import type { PageUnderTest } from './pages';
import { setStage } from './stage';
import type { Stage } from './stage';

/**
 * No page is wider than a phone. Served by `playwright.narrow-windows.config.ts` from the
 * BUILT web application; every answer of the API is made up (stage.ts) and full of long names.
 */

const WINDOWS = [{ width: 360, height: 740 }, { width: 1280, height: 800 }];
/** Letters are not equally wide on every machine, so a known page may differ by this much. */
const SLACK = 8;

/** Why the page cannot be measured yet, or 'ready'. Nothing here waits for a fixed time. */
async function readiness(page: Page, stage: Stage, target: PageUnderTest): Promise<string> {
  if (stage.pending.size > 0) return `waits for ${[...stage.pending].join(', ')}`;
  const asked = stage.asked();
  const state = await page.evaluate(async ({ words, dialog }) => {
    await document.fonts.ready;
    // Two frames: what the last answer changed is drawn, and what that asks for is asked.
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const scope = document.querySelector('main') ?? document.body;
    if (document.querySelector('astro-island[ssr]')) return 'an island is not alive yet';
    const fields = [...scope.querySelectorAll<HTMLInputElement>('input, textarea, select')].map((field) => field.value);
    const text = [scope.textContent ?? '', ...fields].join('\n');
    const missing = words.find((word) => !text.includes(word));
    if (missing !== undefined) return `does not show "${missing}"`;
    if (dialog && !document.querySelector('[role="dialog"]')) return 'has not opened its dialog';
    const busy = [...scope.querySelectorAll('[aria-busy="true"], .animate-pulse, .animate-spin')].find((el) => el.checkVisibility());
    return busy ? `still loads: ${busy.getAttribute('data-testid') ?? busy.getAttribute('class')}` : 'ready';
  }, { words: target.shows, dialog: target.opensDialog === true });
  if (state !== 'ready') return state;
  return stage.pending.size > 0 || stage.asked() !== asked ? 'asked for more' : 'ready';
}

const widest = (boxes: Width[]): Width => boxes.reduce((a, b) => (b.px > a.px ? b : a), { px: 0, element: '' });

/** `known` is the number of pixels from the list of today's failures. That list may only get shorter. */
function fits(what: string, found: Width, known = 0): void {
  if (known === 0) expect.soft(found.px, `${what} is ${found.px} px too wide: ${found.element}`).toBe(0);
  else if (found.px === 0) expect.soft(found.px, `${what} fits now, take its ${known} px out of knownTooWide.ts`).toBe(known);
  else expect.soft(found.px, `${what} is ${found.px} px too wide, more than the known ${known}: ${found.element}`).toBeLessThanOrEqual(known + SLACK);
}

async function open(page: Page, target: PageUnderTest): Promise<Stage> {
  const stage = await setStage(page, { signedIn: !target.signedOut });
  await page.goto(target.path);
  await expect.poll(() => readiness(page, stage, target), { message: `${target.path} is ready`, intervals: [50, 100, 200] }).toBe('ready');
  return stage;
}

for (const size of WINDOWS) {
  test.describe(`${size.width} px`, () => {
    test.use({ viewport: size });
    for (const target of PAGES) {
      test(target.path, async ({ page }, testInfo) => {
        const stage = await open(page, target);
        const found = await measure(page);
        for (const address of stage.unanswered) testInfo.annotations.push({ type: 'no made-up answer for', description: address });

        expect.soft(stage.errors, 'the page threw nothing').toEqual([]);
        const known = KNOWN_TOO_WIDE.find((entry) => entry.path === target.path && entry.width === size.width);
        const where = `${target.path} at ${size.width} px`;
        fits(`${where}: the page`, found.page, known?.px);
        fits(`${where}: the open dialog`, widest(found.dialogs), known?.dialog);
        if (known?.headCut) expect.soft(found.head, `${where}: the title and the first button can be seen now, take headCut out of knownTooWide.ts`).not.toEqual([]);
        else expect.soft(found.head, `${where}: the title and the first button can be seen`).toEqual([]);
      });
    }
  });
}

test('the list of known pages names only pages that are opened', () => {
  const opened = new Set(WINDOWS.flatMap(({ width }) => PAGES.map(({ path }) => `${path} ${width}`)));
  const names = KNOWN_TOO_WIDE.map(({ path, width }) => `${path} ${width}`);
  expect(names.filter((name) => !opened.has(name))).toEqual([]);
  expect(new Set(names).size, 'no page is listed twice').toBe(names.length);
});

// The frame of the pages clips, so a check of the document alone would pass whatever a page does.
test('a page that a style makes too wide is found, with the element', async ({ page }) => {
  await page.setViewportSize(WINDOWS[0]);
  await open(page, { path: '/settings', shows: [] });
  expect((await measure(page)).page.px).toBe(0);
  await page.addStyleTag({ content: '[data-testid="settings-search"] { min-width: 500px !important; }' });
  const found = (await measure(page)).page;
  expect(found.px).toBeGreaterThan(100);
  expect(found.element).toMatch(/^\[data-testid="settings-search"\]/);
});
