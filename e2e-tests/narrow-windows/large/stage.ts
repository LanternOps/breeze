// Puts the large answers under a page, as ../stage.ts does for the small ones.
import type { Page } from 'playwright';
import { base, big as first } from './answers';
import { more1 } from './more1';
import { more2 } from './more2';
import { more3 } from './more3';
import { more4 } from './more4';
import { more5 } from './more5';
const big: typeof first = { ...first, ...more1, ...more2, ...more3, ...more4, ...more5 };
import { user } from '../answers/shell';
import { ID, NOW } from '../names';
export const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:14399';
/** A machine whose browser is not the one this Playwright downloads names it here, as in playwright.narrow-windows.config.ts. */
export const BROWSER = { executablePath: process.env.E2E_CHROMIUM_PATH };
const ONE = '/([0-9a-f]{8}-[0-9a-f-]{27})';
const pat = Object.keys({ ...base, ...big }).filter((k) => k.includes('/:')).map((k) => ({ k, re: new RegExp(`^${k.replace(/\/:[^/]+/g, ONE)}$`) }));
const EMPTY = { data: [], items: [], results: [], total: 0, pagination: { page: 1, limit: 50, total: 0, totalPages: 0 } };
export function answer(method: string, url: URL, body: any) {
  const a = `${method} ${url.pathname.replace('/api/v1', '')}`;
  if (a in big) return big[a]!(url, body);
  if (a in base) return typeof base[a] === 'function' ? base[a](url) : base[a];
  for (const { k, re } of pat) { const m = re.exec(a); if (m) return k in big ? big[k]!(url, body, m[1]) : typeof base[k] === 'function' ? base[k](url) : base[k]; }
  return undefined;
}
export type St = { pending: number; asked: string[]; unanswered: Set<string>; errors: string[] };
export async function stage(page: Page, o: { allOrgs: boolean }): Promise<St> {
  const s: St = { pending: 0, asked: [], unanswered: new Set(), errors: [] };
  await page.clock.setFixedTime(new Date(NOW));
  await page.context().addCookies([{ name: 'breeze.locale', value: 'en', domain: '127.0.0.1', path: '/' }]);
  await page.addInitScript(({ person, ids, all }) => {
    localStorage.setItem('breeze.locale', 'en'); localStorage.setItem('breeze-onboarding-complete', 'true'); localStorage.setItem('breeze.whatsNew.lastSeenVersion', '9999.0.0');
    localStorage.setItem('breeze-auth', JSON.stringify({ state: { user: person, isAuthenticated: true }, version: 2 }));
    if (!localStorage.getItem('breeze-org')) localStorage.setItem('breeze-org', JSON.stringify({ state: { currentPartnerId: ids.partner, currentOrgId: all ? null : ids.org, lastOrgId: ids.org, allOrgs: all, serviceManagementMode: 'native', recentOrgIds: [] }, version: 0 }));
  }, { person: { ...user, name: 'Alex Example', email: 'person0@example.com' }, ids: ID, all: o.allOrgs });
  await page.addInitScript('globalThis.__name = (f) => f');
  page.on('pageerror', (e) => s.errors.push(e.message.slice(0, 200)));
  await page.routeWebSocket(/.*/, () => {});
  await page.route((u) => u.hostname !== '127.0.0.1', (r) => r.abort());
  await page.route('**/api/v1/**', async (r) => {
    const q = r.request(), url = new URL(q.url()); s.pending++; s.asked.push(`${q.method()} ${url.pathname.replace('/api/v1', '')}${url.search}`);
    let body: any; try { body = q.postDataJSON(); } catch { body = null; }
    let a: unknown; try { a = answer(q.method(), url, body); } catch (e) { console.log('ANSWER THREW', url.pathname, e); }
    if (a === undefined) s.unanswered.add(`${q.method()} ${url.pathname.replace('/api/v1', '')}`);
    await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(a === undefined ? EMPTY : a) }).catch(() => {}); s.pending--;
  });
  return s;
}
/** Nothing asked and nothing waiting for 400 ms, and every island alive. */
export async function settled(page: Page, s: St, max = 20000) {
  const t0 = Date.now(); let n = -1, quiet = Date.now();
  while (Date.now() - t0 < max) {
    if (s.pending || s.asked.length !== n) { n = s.asked.length; quiet = Date.now(); }
    else if (Date.now() - quiet > 400 && !(await page.evaluate(() => !!document.querySelector('astro-island[ssr]')).catch(() => true))) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}
