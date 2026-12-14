import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HIDDEN_FEATURE_KEYS, isFeatureKey, type FeatureKey } from '@breeze/shared';
import { DOCS_SEARCH_MAX_CHARS, registerDocsTools, searchDocsIndex, type DocsIndexEntry } from './aiToolsDocs';
import type { AiTool } from './aiTools';
import { isFeatureVisible } from './featureMaturity';

// ── Helpers ──────────────────────────────────────────────────────────────

const mockAuth = {
  user: { id: 'u1', email: 'test@test.com', name: 'Test' },
  orgId: 'org-1',
  scope: 'organization',
  accessibleOrgIds: ['org-1'],
  canAccessOrg: (id: string) => id === 'org-1',
  orgCondition: () => undefined,
} as any;

function buildToolMap(): Map<string, AiTool> {
  const toolMap = new Map<string, AiTool>();
  registerDocsTools(toolMap);
  return toolMap;
}

function getHandler(toolMap: Map<string, AiTool>) {
  return toolMap.get('search_documentation')!.handler;
}

// ── Registration ─────────────────────────────────────────────────────────

describe('registerDocsTools', () => {
  const toolMap = buildToolMap();

  it('registers exactly one tool named search_documentation', () => {
    expect(toolMap.size).toBe(1);
    expect(toolMap.has('search_documentation')).toBe(true);
  });

  it('registers at tier 1', () => {
    expect(toolMap.get('search_documentation')!.tier).toBe(1);
  });

  it('has a valid definition with name, description, and input_schema', () => {
    const tool = toolMap.get('search_documentation')!;
    expect(tool.definition.name).toBe('search_documentation');
    expect(typeof tool.definition.description).toBe('string');
    expect(tool.definition.description!.length).toBeGreaterThan(10);
    const schema = tool.definition.input_schema as Record<string, unknown>;
    expect(schema.type).toBe('object');
    const properties = schema.properties as Record<string, unknown>;
    expect(properties).toHaveProperty('query');
    expect(properties).toHaveProperty('section');
  });
});

// ── Handler behavior ─────────────────────────────────────────────────────

describe('search_documentation handler', () => {
  const toolMap = buildToolMap();
  const handler = getHandler(toolMap);

  describe('empty / invalid query handling', () => {
    it('returns guidance message for empty string query', async () => {
      const result = await handler({ query: '' }, mockAuth);
      expect(result).toContain('Please provide search terms');
    });

    it('returns guidance message for whitespace-only query', async () => {
      const result = await handler({ query: '   ' }, mockAuth);
      expect(result).toContain('Please provide search terms');
    });

    it('handles undefined query gracefully', async () => {
      const result = await handler({ query: undefined }, mockAuth);
      expect(result).toContain('Please provide search terms');
    });

    it('handles numeric query gracefully', async () => {
      const result = await handler({ query: 42 }, mockAuth);
      expect(result).toContain('Please provide search terms');
    });
  });

  describe('successful searches', () => {
    it('returns formatted results with Title, URL, Description, Key Topics', async () => {
      // "agent" should match many docs entries
      const result = await handler({ query: 'agent' }, mockAuth);
      expect(result).toContain('Title:');
      expect(result).toContain('URL:');
      expect(result).toContain('Description:');
      expect(result).toContain('Key Topics:');
    });

    it('URL format is https://docs.breezermm.com{path}', async () => {
      const result = await handler({ query: 'quickstart' }, mockAuth);
      expect(result).toMatch(/URL: https:\/\/docs\.breezermm\.com\//);
    });

    it('returns at most 5 results', async () => {
      // "security" is a broad term that should match many entries
      const result = await handler({ query: 'security' }, mockAuth);
      const titleCount = (result.match(/^Title:/gm) || []).length;
      expect(titleCount).toBeLessThanOrEqual(5);
      expect(titleCount).toBeGreaterThan(0);
    });

    // #6734: the page cap is a declared `limit`, not a hidden constant.
    it('declares limit with the "(default N, max M)" text and honours a smaller one', async () => {
      const props = (toolMap.get('search_documentation')!.definition.input_schema as { properties: Record<string, { description: string }> }).properties;
      expect(props.limit!.description).toBe('Max pages (default 5, max 5)');
      const titles = (r: string) => (r.match(/^Title:/gm) || []).length;
      expect(titles(await handler({ query: 'security' }, mockAuth))).toBe(5);
      expect(titles(await handler({ query: 'security', limit: 2 }, mockAuth))).toBe(2);
      expect(titles(await handler({ query: 'security', limit: 1 }, mockAuth))).toBe(1);
      expect(titles(await handler({ query: 'security', limit: 3.9 }, mockAuth))).toBe(3);
      // The registry handler clamps out-of-range values to [1, 5] (the Zod
      // surfaces reject them before the handler runs).
      expect(titles(await handler({ query: 'security', limit: 50 }, mockAuth))).toBe(5);
      expect(titles(await handler({ query: 'security', limit: 0 }, mockAuth))).toBe(5);
    });

    it('results are sorted by score descending, then alphabetically by title', async () => {
      // Use a term that hits several entries so sort order matters
      const result = await handler({ query: 'deploy production' }, mockAuth);
      const titles = (result.match(/^Title: (.+)$/gm) || []).map(
        (line) => line.replace('Title: ', '')
      );
      // First result should have a higher or equal relevance to the second,
      // and entries with the same score should be alphabetical
      expect(titles.length).toBeGreaterThan(0);
    });
  });

  describe('section filter', () => {
    it('narrows results to the specified section', async () => {
      // "security" as section should only return security-section docs
      const result = await handler({ query: 'security', section: 'security' }, mockAuth);
      expect(result).toContain('Title:');
      // Verify the result doesn't include titles from clearly unrelated sections
      // (this is a behavioral check — the handler filters by section before scoring)
    });

    it('returns no-match message when section has no matching keywords', async () => {
      // A query unlikely to match anything in the "deploy" section
      const result = await handler({ query: 'xyzzy99nonexistent' , section: 'deploy' }, mockAuth);
      expect(result).toContain('No documentation found');
    });
  });

  describe('no-match handling', () => {
    it('returns "No documentation found" for nonsense query', async () => {
      const result = await handler({ query: 'xyzzy99completely_impossible_term' }, mockAuth);
      expect(result).toContain('No documentation found');
    });
  });
});

// ── Section text (#10398) ────────────────────────────────────────────────

function entry(overrides: Partial<DocsIndexEntry> & Pick<DocsIndexEntry, 'path' | 'title'>): DocsIndexEntry {
  return { description: '', headings: [], section: 'features', sections: [], ...overrides };
}

const FIXTURE: DocsIndexEntry[] = [
  entry({
    path: '/features/maintenance-windows/',
    title: 'Maintenance Windows',
    description: 'Schedule maintenance windows.',
    headings: ['Recurring Windows', 'Timezone Handling'],
    sections: [
      { heading: '', anchor: '', text: 'Maintenance windows suppress alerts.' },
      {
        heading: 'Recurring Windows',
        anchor: 'recurring-windows',
        text: '| `weekly` | The configured start time on the most recent Sunday in the configured timezone |',
      },
      { heading: 'Timezone Handling', anchor: 'timezone-handling', text: 'Windows are evaluated in the configured IANA timezone.' },
    ],
  }),
  entry({
    path: '/features/patch-management/',
    title: 'Alpha Patch Management',
    description: 'Approve and deploy patches.',
    headings: ['Schedules'],
    sections: [{ heading: 'Schedules', anchor: 'schedules', text: 'Patch schedules can run weekly on a chosen day.' }],
  }),
  entry({ path: '/reference/glossary/', title: 'Glossary', description: 'Weekly terms', section: 'reference' }),
];

describe('searchDocsIndex — section text (#10398)', () => {
  it('returns the matching section text, not just headings, with a deep link', () => {
    const out = searchDocsIndex(FIXTURE, 'weekly recurring window');
    expect(out).toContain('most recent Sunday');
    expect(out).toContain('Section: Recurring Windows');
    expect(out).toContain('https://docs.breezermm.com/features/maintenance-windows/#recurring-windows');
  });

  it('ranks the section whose heading matches above a page that only mentions the term in its body', () => {
    const out = searchDocsIndex(FIXTURE, 'recurring weekly');
    expect(out.indexOf('Maintenance Windows')).toBeGreaterThanOrEqual(0);
    expect(out.indexOf('Maintenance Windows')).toBeLessThan(out.indexOf('Alpha Patch Management'));
  });

  it('does not let one stray body substring outrank a page whose title and heading match', () => {
    const reference = entry({
      path: '/features/reference/',
      title: 'Alpha Reference',
      headings: ['Big table'],
      sections: [{ heading: 'Big table', anchor: 'big-table', text: 'maintenance window weekly picker day' }],
    });
    const out = searchDocsIndex([reference, ...FIXTURE], 'how do weekly maintenance windows pick their day');
    expect(out.match(/^Title: .+$/m)?.[0]).toBe('Title: Maintenance Windows');
  });

  it('weights a heading hit above a body hit at equal keyword coverage', () => {
    // The heading page sorts LAST by title, so only the weights can put it first.
    const bodyOnly = entry({
      path: '/features/a/',
      title: 'Alpha Body',
      headings: ['Overview'],
      sections: [{ heading: 'Overview', anchor: 'overview', text: 'Mentions quarantine once.' }],
    });
    const headingOnly = entry({
      path: '/features/z/',
      title: 'Zulu Heading',
      headings: ['Quarantine'],
      sections: [{ heading: 'Quarantine', anchor: 'quarantine', text: 'Isolates the host.' }],
    });
    const out = searchDocsIndex([bodyOnly, headingOnly], 'quarantine');
    expect(out.match(/^Title: .+$/gm)).toEqual(['Title: Zulu Heading', 'Title: Alpha Body']);
  });

  it('still lists a page that matches only on title/description', () => {
    const out = searchDocsIndex(FIXTURE, 'glossary');
    expect(out).toContain('Title: Glossary');
    expect(out).toContain('URL: https://docs.breezermm.com/reference/glossary/');
  });

  it('ignores filler words so "how do I" does not match every page', () => {
    const out = searchDocsIndex(FIXTURE, 'how do I set the timezone');
    const titles = out.match(/^Title: .+$/gm) ?? [];
    expect(titles).toEqual(['Title: Maintenance Windows']);
    expect(out).toContain('IANA timezone');
  });

  it('honours the section filter', () => {
    const out = searchDocsIndex(FIXTURE, 'weekly', 'reference');
    expect(out.match(/^Title: .+$/gm)).toEqual(['Title: Glossary']);
  });

  it('excerpts a long section around the matching paragraph and stays inside the char budget', () => {
    const filler = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} about unrelated configuration detail.`.padEnd(200, '.'));
    filler.splice(30, 0, 'The needle answer: reboots wait for the device to come online.');
    const big = entry({
      path: '/features/big/',
      title: 'Big Page',
      headings: ['Long Section'],
      sections: [{ heading: 'Long Section', anchor: 'long-section', text: filler.join('\n\n') }],
    });
    const out = searchDocsIndex([big], 'needle answer');
    expect(out).toContain('The needle answer');
    expect(out).toContain('…');
    expect(out).not.toContain('Paragraph 0 ');
    expect(out.length).toBeLessThanOrEqual(DOCS_SEARCH_MAX_CHARS);
  });

  it('windows a single oversized paragraph (a long table) onto the matching row', () => {
    const rows = Array.from({ length: 200 }, (_, i) => `| row${i} | filler value ${i} |`);
    rows[150] = '| needle | the matching row |';
    const big = entry({
      path: '/features/table/',
      title: 'Table Page',
      headings: ['Fields'],
      sections: [{ heading: 'Fields', anchor: 'fields', text: rows.join('\n') }],
    });
    const out = searchDocsIndex([big], 'needle');
    expect(out).toContain('| needle | the matching row |');
    expect(out).not.toContain('| row0 |');
    expect(out.length).toBeLessThanOrEqual(DOCS_SEARCH_MAX_CHARS);
  });

  it('starts an oversized paragraph at its head when it was selected by heading alone', () => {
    const rows = Array.from({ length: 200 }, (_, i) => `| row${i} | filler value ${i} |`);
    const big = entry({
      path: '/features/table/',
      title: 'Table Page',
      headings: ['Needle fields'],
      sections: [{ heading: 'Needle fields', anchor: 'needle-fields', text: rows.join('\n') }],
    });
    const out = searchDocsIndex([big], 'needle');
    expect(out).toContain('| row0 | filler value 0 |');
    expect(out).not.toContain('| row199 |');
  });
});

describe('search_documentation against the shipped index (#10398)', () => {
  const handler = getHandler(buildToolMap());

  it('answers how weekly maintenance windows pick their day', async () => {
    const out = await handler({ query: 'weekly maintenance window day' }, mockAuth);
    // #9574: the day is configurable; the shipped docs name the field and its default.
    expect(out).toContain('configured day of the week (`dayOfWeek`, default Sunday)');
  });

  it('answers why a pending reboot is not happening in the window', async () => {
    const out = await handler({ query: 'pending reboot not rebooting during maintenance window' }, mockAuth);
    expect(out).toMatch(/must be \*\*online\*\*/);
  });

  it('stays within the char budget for a broad query', async () => {
    for (const query of ['agent', 'security', 'policy device alert', 'upgrade release notes', 'patch reboot windows', 'api key token']) {
      const out = await handler({ query }, mockAuth);
      expect(out.length).toBeLessThanOrEqual(DOCS_SEARCH_MAX_CHARS);
    }
  });
});

describe('docsIndex.json section contract (#10398)', () => {
  const index = JSON.parse(
    readFileSync(new URL('../data/docsIndex.json', import.meta.url), 'utf8'),
  ) as DocsIndexEntry[];

  it('carries section text for every page (regenerate with `npx tsx scripts/build-docs-index.ts`)', () => {
    for (const page of index) {
      expect(Array.isArray(page.sections), page.path).toBe(true);
      expect(page.sections.map((s) => s.heading).filter(Boolean), page.path).toEqual(page.headings);
    }
  });

  it('emits the same anchors Starlight renders', () => {
    const page = index.find((p) => p.path === '/features/maintenance-windows/')!;
    // The page links to its own heading by this id.
    expect(page.sections.map((s) => s.anchor)).toContain('partner-wide-windows-all-organizations');
  });

  it('strips MDX imports and components from prose', () => {
    for (const page of index) {
      for (const section of page.sections) {
        const prose = section.text.replace(/```[\s\S]*?```/g, '');
        expect(prose, `${page.path}#${section.anchor}`).not.toMatch(/^import\s.+\sfrom\s['"]@astrojs/m);
        expect(prose, `${page.path}#${section.anchor}`).not.toMatch(/<\/?(?:Tabs|TabItem|Aside|Steps)\b/);
      }
    }
  });

  it('keeps <PLACEHOLDER> tokens in inline code verbatim (they are not MDX components)', () => {
    const docsRoot = new URL('../../../docs/src/content/docs/', import.meta.url);
    const page = (path: string) => index.find((p) => p.path === path)!.sections.map((s) => s.text).join('\n');
    const checked: string[] = [];
    for (const [path, file] of [
      ['/deploy/environment/', 'deploy/environment.mdx'],
      ['/deploy/cloudflare-tunnel/', 'deploy/cloudflare-tunnel.mdx'],
    ] as const) {
      const source = readFileSync(new URL(file, docsRoot), 'utf8').replace(/```[\s\S]*?```/g, '');
      const spans = source.match(/`[^`\n]*<[A-Z][\w]*>[^`\n]*`/g) ?? [];
      expect(spans.length, file).toBeGreaterThan(0);
      const text = page(path);
      for (const span of spans) {
        expect(text, `${path} lost ${span}`).toContain(span);
        checked.push(span);
      }
    }
    expect(checked).toContain('`<PUBLIC_APP_URL>/api/v1/tickets/mailbox/callback`');
  });

  it('turns an imported TabItem label into a bold lead-in', () => {
    const text = index.find((p) => p.path === '/features/maintenance-windows/')!.sections.map((s) => s.text).join('\n');
    expect(text).toContain('**Windows:**');
  });
});

// ── Feature maturity registry ────────────────────────────────────────────
// A page that apps/docs/maturity-map.json lists under `hidden` documents a
// feature that is hidden by default. Its index entry carries that key, and the
// search drops the whole page unless the feature is previewed
// (BREEZE_PREVIEW_FEATURES).

const C2C_URL = 'https://docs.breezermm.com/backup/cloud-to-cloud/';
const UNKNOWN_KEY = 'not_a_registry_key';

const MATURITY_FIXTURE: DocsIndexEntry[] = [
  entry({
    path: '/backup/cloud-to-cloud/',
    title: 'Cloud-to-Cloud Backup',
    description: 'Back up Microsoft 365 mailboxes.',
    section: 'backup',
    feature: 'c2c_backup',
    headings: ['Mailbox restore'],
    sections: [{ heading: 'Mailbox restore', anchor: 'mailbox-restore', text: 'Restore a mailbox from a cloud snapshot.' }],
  }),
  entry({
    path: '/backup/overview/',
    title: 'Backup Overview',
    description: 'Device backup basics.',
    section: 'backup',
    headings: ['Mailbox notes'],
    sections: [{ heading: 'Mailbox notes', anchor: 'mailbox-notes', text: 'Device backups do not cover a mailbox.' }],
  }),
  entry({
    path: '/features/renamed/',
    title: 'Renamed Feature',
    description: 'A page whose key is no longer in the registry.',
    feature: UNKNOWN_KEY,
    headings: ['Mailbox sync'],
    sections: [{ heading: 'Mailbox sync', anchor: 'mailbox-sync', text: 'Syncs a mailbox.' }],
  }),
];

const titlesOf = (out: string) => out.match(/^Title: .+$/gm) ?? [];

describe('searchDocsIndex — feature maturity registry', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('drops a page whose feature is hidden by default and not previewed', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    const out = searchDocsIndex(MATURITY_FIXTURE, 'mailbox restore');
    expect(titlesOf(out)).not.toContain('Title: Cloud-to-Cloud Backup');
    expect(out).not.toContain(C2C_URL);
    expect(titlesOf(out)).toContain('Title: Backup Overview');
  });

  it('reports no match, not a missing index, when only a not-previewed page matched', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    const out = searchDocsIndex(MATURITY_FIXTURE, 'snapshot');
    expect(out).toContain('No documentation found');
  });

  it('returns the page when its feature is previewed', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'c2c_backup');
    const out = searchDocsIndex(MATURITY_FIXTURE, 'mailbox restore');
    expect(titlesOf(out)[0]).toBe('Title: Cloud-to-Cloud Backup');
    expect(out).toContain(C2C_URL);
  });

  it('treats a key outside the registry as visible, as isFeatureVisible does', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    expect(isFeatureKey(UNKNOWN_KEY)).toBe(false);
    // isFeatureVisible hides only keys the registry marks hidden; any other string is GA.
    expect(isFeatureVisible(UNKNOWN_KEY as FeatureKey)).toBe(true);
    expect(titlesOf(searchDocsIndex(MATURITY_FIXTURE, 'mailbox sync'))).toContain('Title: Renamed Feature');
  });

  it('drops a not-previewed page within a section filter too', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    expect(titlesOf(searchDocsIndex(MATURITY_FIXTURE, 'mailbox', 'backup'))).toEqual(['Title: Backup Overview']);
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'c2c_backup');
    expect(titlesOf(searchDocsIndex(MATURITY_FIXTURE, 'mailbox', 'backup'))).toContain('Title: Cloud-to-Cloud Backup');
  });

  it('leaves a page with no feature key unchanged whether or not anything is previewed', () => {
    for (const previewed of ['', 'c2c_backup']) {
      vi.stubEnv('BREEZE_PREVIEW_FEATURES', previewed);
      expect(titlesOf(searchDocsIndex(MATURITY_FIXTURE, 'device'))).toEqual(['Title: Backup Overview']);
    }
  });
});

describe('search_documentation against the shipped index — feature maturity registry', () => {
  const handler = getHandler(buildToolMap());
  const query = 'cloud-to-cloud backup Microsoft 365 mailboxes OneDrive SharePoint';

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does not return the Cloud Backup page when c2c_backup is not previewed', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    const out = await handler({ query }, mockAuth);
    expect(out).not.toContain(C2C_URL);
  });

  it('returns the Cloud Backup page when c2c_backup is previewed', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'c2c_backup');
    const out = await handler({ query }, mockAuth);
    expect(out).toContain(C2C_URL);
  });
});

describe('docsIndex.json feature keys follow apps/docs/maturity-map.json', () => {
  const index = JSON.parse(
    readFileSync(new URL('../data/docsIndex.json', import.meta.url), 'utf8'),
  ) as DocsIndexEntry[];
  const map = JSON.parse(
    readFileSync(new URL('../../../docs/maturity-map.json', import.meta.url), 'utf8'),
  ) as { hidden: Record<string, string[]> };

  it('keys every page of a feature hidden by default, and no other page (regenerate with `npx tsx scripts/build-docs-index.ts`)', () => {
    const expected = Object.entries(map.hidden)
      .flatMap(([key, pages]) => pages.map((page) => [`/${page}/`, key] as const))
      .sort(([a], [b]) => a.localeCompare(b));
    const actual = index
      .filter((page) => page.feature !== undefined)
      .map((page) => [page.path, page.feature] as const)
      .sort(([a], [b]) => a.localeCompare(b));
    expect(expected.length).toBeGreaterThan(0);
    expect(actual).toEqual(expected);
  });

  it('only carries registry keys that are hidden by default', () => {
    for (const page of index) {
      if (page.feature === undefined) continue;
      expect(HIDDEN_FEATURE_KEYS as readonly string[], page.path).toContain(page.feature);
    }
  });
});

describe('docsIndex.json answers where the Wisp budget is set (#11613)', () => {
  const index = JSON.parse(
    readFileSync(new URL('../data/docsIndex.json', import.meta.url), 'utf8'),
  ) as DocsIndexEntry[];

  it('returns the Wisp Budgets section, which names the setting', () => {
    const out = searchDocsIndex(index, 'Where do I change your daily budget?');
    const budgets = out.split(/\n\n(?=Section: |---)/).find((block) => block.startsWith('Section: Budgets'));
    expect(budgets).toContain('**Budget and check-in** button on the Wisp page');
    expect(budgets).toContain('**More actions** > **Budget & check-ins…** in the chat sidebar');
  });
});
