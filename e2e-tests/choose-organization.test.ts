import { chromium, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chooseOrganization, firstOrganization } from './choose-organization';

let browser: Browser;
let page: Page;
beforeAll(async () => {
  browser = await chromium.launch({ executablePath: process.env.E2E_CHROMIUM_PATH });
  page = await browser.newPage();
  page.setDefaultTimeout(2_000);
}, 30_000);
afterAll(() => browser?.close());

/** The two forms of `OrgChoice`, by the test ids they have in the app. */
const ORGS = [{ id: '', name: 'Choose…' }, { id: '__msp__', name: 'All organizations' }, { id: 'a', name: 'Acme' }, { id: 'b', name: 'Birch' }, { id: 'c', name: 'Main', detail: 'Harbour' }];
const show = (form: 'short' | 'long', after = 0) => page.setContent(`
  <div id="root"><select data-testid="org" aria-busy="true"><option value="">Choose…</option><option value="b" selected>Loading…</option></select></div>
  <output></output>
  <script>{
    const orgs = ${JSON.stringify(ORGS)}, root = document.getElementById('root');
    const chosen = (id) => { document.querySelector('output').textContent = id; };
    const short = () => {
      root.innerHTML = '<select data-testid="org">' + orgs.map((o) => '<option value="' + o.id + '">' + o.name + (o.detail ? ' (' + o.detail + ')' : '') + '</option>').join('') + '</select>';
      root.firstChild.onchange = (e) => chosen(e.target.value);
    };
    const long = () => {
      root.innerHTML = '<div data-testid="org"><button data-testid="org-trigger">Choose…</button></div>';
      const field = root.firstChild, close = () => field.querySelector('[data-testid="org-popover"]')?.remove();
      field.firstChild.onclick = () => {
        const list = document.createElement('div');
        list.dataset.testid = 'org-popover';
        list.innerHTML = '<input data-testid="org-search"><ul data-testid="org-list"></ul>';
        const draw = (text) => {
          list.lastChild.innerHTML = orgs.filter((o) => text.toLowerCase().split(/\\s+/).every((word) => (o.name + ' ' + (o.detail || '')).toLowerCase().includes(word))).slice(0, text ? 9 : 3)
            .map((o) => '<li><button data-testid="org-option-' + o.id + '">' + o.name + '</button></li>').join('');
          for (const b of list.querySelectorAll('button')) b.onclick = () => { chosen(b.dataset.testid.slice('org-option-'.length)); close(); };
        };
        list.firstChild.oninput = (e) => draw(e.target.value);
        list.onkeydown = (e) => { if (e.key === 'Escape') close(); };
        field.append(list); draw(''); list.firstChild.focus();
      };
    };
    setTimeout(${form}, ${after});
  }</script>`);
const chosen = () => page.locator('output').textContent();

describe.each(['short', 'long'] as const)('an organization in the %s form of the field', (form) => {
  beforeEach(() => show(form, 50));

  it('is the first one when none is named, and its name comes back', async () => {
    expect(await chooseOrganization(page, 'org')).toEqual({ id: 'a', name: 'Acme' });
    expect(await chosen()).toBe('a');
  });

  it('is found by its name where the list is cut', async () => {
    expect(await chooseOrganization(page, 'org', { id: 'b', name: 'Birch' })).toEqual({ id: 'b', name: 'Birch' });
    expect(await chosen()).toBe('b');
  });

  it('is found by the name that the short form shows, with the city behind it', async () => {
    await chooseOrganization(page, 'org', { id: 'c', name: 'Main (Harbour)' });
    expect(await chosen()).toBe('c');
  });

  it('can be read without a choice', async () => {
    expect(await firstOrganization(page, 'org')).toEqual({ id: 'a', name: 'Acme' });
    expect(await chosen()).toBe('');
    expect(await page.getByTestId('org-popover').count()).toBe(0);
  });
});
