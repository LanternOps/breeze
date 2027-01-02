import type { Page } from '@playwright/test';
import { deviceAnswers } from './answers/devices';
import { operationAnswers } from './answers/operations';
import { organizationAnswers } from './answers/organizations';
import { serviceAnswers } from './answers/service';
import { shellAnswers, user } from './answers/shell';
import type { Answer, Answers } from './answers/types';
import { LANGUAGE } from './language';
import { ID, NOW } from './names';

const SETS: Record<string, Answers> = { shellAnswers, deviceAnswers, organizationAnswers, serviceAnswers, operationAnswers };

/** One segment of an address. Only an id: `/alerts/channels` is another question than `/alerts/:id`. */
const ONE_ID = '/[0-9a-f]{8}-[0-9a-f-]{27}';

/** Empty in every envelope that the API uses, so a page that asks for something unknown shows "nothing here yet". */
export const EMPTY = { data: [], items: [], results: [], total: 0, pagination: { page: 1, limit: 50, total: 0, totalPages: 0 } };

const exact = new Map<string, Answer>();
const patterns: { key: RegExp; answer: Answer }[] = [];
for (const [name, answers] of Object.entries(SETS)) {
  for (const [address, answer] of Object.entries(answers)) {
    if (exact.has(address)) throw new Error(`Two made-up answers for "${address}" (the second one in ${name})`);
    exact.set(address, answer);
    if (address.includes('/:')) patterns.push({ key: new RegExp(`^${address.replace(/\/:[^/]+/g, ONE_ID)}$`), answer });
  }
}

function answerFor(address: string): Answer | undefined {
  return exact.get(address) ?? patterns.find((pattern) => pattern.key.test(address))?.answer;
}

/** What the made-up API says to `GET /devices/…`, or undefined when no answer knows the address. */
export function bodyFor(address: string, url: URL): unknown {
  const answer = answerFor(address);
  return typeof answer === 'function' ? answer(url) : answer;
}

export type Stage = {
  /** Requests that wait for their answer. */
  pending: Set<string>;
  /** How many requests were made so far. */
  asked: () => number;
  /** Addresses that no made-up answer knows. They got an empty one, and the spec fails for them. */
  unanswered: Set<string>;
  /** What the page threw and nobody caught. */
  errors: string[];
};

/**
 * The web server draws with today's date and the browser with the day of the answers, so the timesheet, which
 * names the week, differs in a text when it comes alive. React says so (#418) and draws it again. On any other
 * page, and for anything but a text, #418 is a fault of the page.
 */
const isWeekOfTheTimesheet = (address: string, message: string): boolean =>
  new URL(address).pathname === '/timesheet' && message.includes('React error #418;') && message.includes('args[]=text&');

/** The language and the signed-in person, as the browser keeps them from the last visit. Call before the first `goto`. */
export async function signIn(page: Page, signedIn: boolean): Promise<void> {
  // The choice of a person stands in the browser's storage and in a cookie, which the web server draws by (lib/appearance.ts).
  await page.context().addCookies([{ name: 'breeze.locale', value: LANGUAGE, domain: '127.0.0.1', path: '/' }]);
  await page.addInitScript(({ signedIn, person, ids, language }) => {
    // The empty page between two others has no storage.
    if (location.protocol === 'about:') return;
    localStorage.setItem('breeze.locale', language);
    localStorage.setItem('breeze-onboarding-complete', 'true');
    // A build with a version number tells every new person what is new, on top of every page.
    localStorage.setItem('breeze.whatsNew.lastSeenVersion', '9999.0.0');
    if (!signedIn) return;
    localStorage.setItem('breeze-auth', JSON.stringify({ state: { user: person, isAuthenticated: true }, version: 2 }));
    localStorage.setItem('breeze-org', JSON.stringify({
      state: { currentPartnerId: ids.partner, currentOrgId: ids.org, lastOrgId: ids.org, allOrgs: false, serviceManagementMode: 'native', recentOrgIds: [] },
      version: 0,
    }));
  }, { signedIn, person: user, ids: ID, language: LANGUAGE });
}

/**
 * Puts the made-up API, the clock and the signed-in person in front of the page. Call before the first `goto`.
 * `refused`: the person of the last visit comes back, and the server no longer knows them.
 */
export async function setStage(page: Page, options: { signedIn: boolean; refused?: boolean }): Promise<Stage> {
  const pending = new Set<string>(), unanswered = new Set<string>(), errors: string[] = [];
  let asked = 0;

  // The date stands still at the day of the answers. Timers run on.
  await page.clock.setFixedTime(new Date(NOW));
  await signIn(page, options.signedIn);

  page.on('pageerror', (error) => {
    if (!isWeekOfTheTimesheet(page.url(), error.message)) errors.push(error.message);
  });
  // The live event socket opens and stays silent.
  await page.routeWebSocket(/.*/, () => {});
  // Nothing leaves this machine.
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const address = `${request.method()} ${url.pathname.replace('/api/v1', '')}`;
    const ticket = `${(asked += 1)} ${address}`;
    pending.add(ticket);
    // The sign-in page still gets its own names, so it looks as full as the page that was asked for.
    if (options.refused && address !== 'GET /auth/login-context') {
      await route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"Unauthorized"}' }).catch(() => {});
      pending.delete(ticket);
      return;
    }
    const body = bodyFor(address, url);
    if (body === undefined) unanswered.add(address);
    // A page that is left while it waits takes its requests with it.
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body === undefined ? EMPTY : body) }).catch(() => {});
    pending.delete(ticket);
  });

  return { pending, asked: () => asked, unanswered, errors };
}
