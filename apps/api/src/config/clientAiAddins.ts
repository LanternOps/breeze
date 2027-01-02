/**
 * Where the four AI for Office add-ins are served from (`CLIENT_AI_ADDIN_URLS`).
 *
 * The add-ins are static sites outside this API. Each one is built for its own
 * address (`ADDIN_BASE_URL`), and its manifest lies there as `manifest.xml`. The
 * setting repeats those addresses, so the setup in the console can name the files
 * an administrator gives to the Microsoft 365 admin center:
 *
 *   excel=https://excel.example.com,word=https://word.example.com,…
 *
 * A program may be left out, or named without an address. Blank reads as unset. No value is ever repeated in
 * a problem. `validateConfig()` refuses to start on a problem.
 */

export const CLIENT_AI_ADDIN_APPS = ['excel', 'word', 'powerpoint', 'outlook'] as const;
export type ClientAiAddinApp = (typeof CLIENT_AI_ADDIN_APPS)[number];

export interface ClientAiAddinManifest {
  app: ClientAiAddinApp;
  /** Null while the operator has set no address for this program. */
  url: string | null;
}

const isAddinApp = (name: string): name is ClientAiAddinApp =>
  (CLIENT_AI_ADDIN_APPS as readonly string[]).includes(name);

/**
 * The address, or null when an add-in cannot be served from it. No path: the
 * built add-ins load their scripts and `/config.json` from the root of their host.
 */
function parseAddinAddress(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  return url.pathname === '/' ? url.origin : null;
}

export function parseClientAiAddinUrls(raw: string | undefined): {
  urls: Partial<Record<ClientAiAddinApp, string>>;
  problems: string[];
} {
  const urls: Partial<Record<ClientAiAddinApp, string>> = {};
  const problems: string[] = [];
  const entries = (raw ?? '').split(',').map((entry) => entry.trim());
  entries.forEach((entry, index) => {
    if (!entry) return;
    const at = entry.indexOf('=');
    const app = entry.slice(0, Math.max(at, 0)).trim().toLowerCase();
    if (!isAddinApp(app)) {
      problems.push(`entry ${index + 1} must be name=address, with one of these names: ${CLIENT_AI_ADDIN_APPS.join(', ')}`);
      return;
    }
    const typed = entry.slice(at + 1).trim();
    // A name whose address was cleared: this program is not served.
    if (!typed) return;
    const address = parseAddinAddress(typed);
    if (!address) {
      problems.push(`${app} must be the https://host address the add-in is served from, without path, user name, query or fragment`);
      return;
    }
    if (urls[app]) {
      problems.push(`${app} is named twice`);
      return;
    }
    if (Object.values(urls).includes(address)) {
      problems.push(`${app} has the address of another program, and each needs its own`);
      return;
    }
    urls[app] = address;
  });
  return { urls, problems };
}

/** The manifest of each program, in a fixed order. Read at call time, so tests can change the setting. */
export function clientAiAddinManifests(raw: string | undefined = process.env.CLIENT_AI_ADDIN_URLS): ClientAiAddinManifest[] {
  const { urls } = parseClientAiAddinUrls(raw);
  return CLIENT_AI_ADDIN_APPS.map((app) => ({ app, url: urls[app] ? `${urls[app]}/manifest.xml` : null }));
}
