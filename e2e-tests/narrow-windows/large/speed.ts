//   npx tsx narrow-windows/large/speed.ts '^groups$'      (RATE=1: the CPU at full speed)
// How long a press waits for the next picture on a CPU four times slower. One page at a time, nothing else running.
import { chromium } from 'playwright'; import { BASE, BROWSER, settled, stage } from './stage'; import { ID } from '../names';
const b = await chromium.launch(BROWSER); const want = process.argv[2] ? new RegExp(process.argv[2]) : /./;
const T: [string, string, [string, (p: any) => any][]][] = [
  ['switcher', '/devices', [['open switcher', (p) => p.getByTestId('org-switcher-trigger')], ['type in switcher', 'KEY:a' as any]]],
  ['palette', '/', [['type in search', 'KEY:Control+k,d,i,s,k' as any]]],
  ['devices', '/devices', [['tick all', (p) => p.locator('thead input[type=checkbox]').first()], ['tick one', (p) => p.locator('tbody input[type=checkbox]').nth(3)], ['row menu', (p) => p.locator('tbody tr').nth(2).locator('button').last()]]],
  ['alerts', '/alerts', [['tick all', (p) => p.locator('thead input[type=checkbox]').first()]]],
  ['tickets', '/tickets', [['select 100', (p) => p.getByText(/Select all \d+ shown/)], ['open a ticket', (p) => p.locator('li, [role=row]').filter({ hasText: 'T-2026-101198' }).getByText('New employee starts Monday').first()]]],
  ['groups', '/devices/groups', [['select all', (p) => p.locator('main input[type=checkbox]').first()], ['type in the search', 'IN:main input[type=search], main input[type=text]|s' as any], ['show members', (p) => p.getByText('Show members').first()], ['create group', (p) => p.getByRole('button', { name: /Create Group/ })]]],
  ['orgs', '/organizations', [['sort', (p) => p.locator('thead button').nth(1)], ['chip', (p) => p.getByText(/Setup incomplete \(/)]]],
  ['sites', '/sites', [['sort', (p) => p.locator('thead button').nth(1)], ['type in the search', 'IN:main input[type=search], main input[type=text]|h' as any]]],
  ['scripts', '/scripts', [['run window', (p) => p.getByRole('button', { name: /^Run/ }).nth(1)]]],
  ['script', `/scripts/${ID.script}`, [['type a name', 'IN:main input[type=text]|x' as any]]],
  ['time', '/devices/time', [['site list', (p) => p.locator('main select').first()]]],
  ['patches', '/patches', [['tick all', (p) => p.locator('thead input[type=checkbox]').first()]]],
  ['org', `/organizations/${ID.org}`, [['devices tab', (p) => p.getByRole('tab', { name: /Devices/ }).first()]]],
  ['ticket', `/tickets/${ID.ticket}`, [['type an answer', 'IN:main textarea|x' as any]]],
  ['dev200', '/devices', [['200 rows', 'SEL:200' as any], ['tick all', (p) => p.locator('thead input[type=checkbox]').first()], ['tick one', (p) => p.locator('tbody input[type=checkbox]').nth(3)], ['sort', (p) => p.locator('thead button').nth(1)]]],
  ['org200', '/organizations', [['200 rows', 'SEL:200' as any], ['sort', (p) => p.locator('thead button').nth(1)], ['type in the search', 'IN:main input[type=search], main input[type=text]|h' as any]]],
  ['scr200', '/scripts', [['200 rows', 'SEL:200' as any], ['tick all', (p) => p.locator('thead input[type=checkbox]').first()]]],
  ['keys', `/scripts/${ID.script}`, [['first key', 'IN:main input[type=text]|x' as any], ['second key', 'KEY:y' as any], ['third key', 'KEY:z' as any], ['pick a device', (p) => p.locator('select').last()]]],
];
for (const [n, path, acts] of T.filter(([n]) => want.test(n))) {
  const ctx = await b.newContext({ viewport: { width: 1280, height: 800 }, baseURL: BASE, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC' }); const p = await ctx.newPage(); p.setDefaultTimeout(6000);
  const s = await stage(p, { allOrgs: true }); await p.addInitScript(() => { (window as any).__ev = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) (window as any).__ev.push([e.name, Math.round(e.duration)]); }).observe({ type: 'event', durationThreshold: 16, buffered: true } as any); (window as any).__lt = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) (window as any).__lt.push(Math.round(e.duration)); }).observe({ type: 'longtask', buffered: true }); });
  const c = await ctx.newCDPSession(p); await c.send('Emulation.setCPUThrottlingRate', { rate: +(process.env.RATE ?? 4) }); const t0 = Date.now(); await p.goto(path, { waitUntil: 'commit' }); const ok = await settled(p, s, 30000);
  const long = await p.evaluate(() => (window as any).__lt); const out = [`${n.padEnd(9)} ready ${((Date.now() - t0) / 1000).toFixed(1)}s${ok ? '' : ' (not settled)'} longest task ${Math.max(0, ...long)} ms`];
  for (const [label, act] of acts) { await p.evaluate(() => { (window as any).__ev = []; (window as any).__lt = []; });
    try { const a = act as any; if (typeof a === 'string' && a.startsWith('SEL:')) { await p.locator('main select').last().selectOption(a.slice(4)); await settled(p, s); } else if (typeof a === 'string') { if (a.startsWith('IN:')) { const [sel, k] = a.slice(3).split('|'); await p.locator(sel!).first().click(); await p.waitForTimeout(300); await p.evaluate(() => { (window as any).__ev = []; (window as any).__lt = []; }); await p.keyboard.press(k!); } else for (const k of a.slice(4).split(',')) { await p.keyboard.press(k); await p.waitForTimeout(150); } } else await a(p).click();
      await p.waitForTimeout(1500); const r = await p.evaluate(() => ({ e: (window as any).__ev, l: (window as any).__lt })); out.push(`${label}: press→picture ${Math.max(0, ...r.e.map((x: any) => x[1]))} ms, longest task ${Math.max(0, ...r.l)} ms`); } catch (e) { out.push(`${label}: FAILED ${String(e).split('\n')[0]!.slice(0, 120)}`); } }
  console.log(out.join('\n    ')); await ctx.close();
}
await b.close();
