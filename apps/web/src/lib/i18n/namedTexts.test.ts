import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listSourceFiles, WEB_SRC } from '../__tests__/uiCoherenceGuard';
import { i18n } from './index';
import { addTexts, englishTexts, onTextsAdded } from './loadedTexts';
import { catalogues, namedByPage, namedTexts, pagesTexts, pickTexts, type Catalogues } from './namedTexts.mjs';

const SMALL: Catalogues = {
  common: { ok: 'OK', nav: { home: 'Home' }, actions: { save: 'Save' } },
  tickets: { title: 'Tickets', list: { empty: 'None', rows_one: '1 row', rows_other: '{{count}} rows' }, chip: { late: 'Late' } },
  errors: { NOT_FOUND: 'Gone' },
};
const named = (source: string) => namedTexts(source, 'part.tsx', SMALL);

describe('the texts that a file names', () => {
  it('names its literal keys, in its own catalogue and in the one before the colon', () => {
    expect(named(`const { t } = useTranslation('tickets'); t('list.empty'); t('title'); i18n.t('common:nav.home'); i18n.t('actions.save')`))
      .toEqual(['common:actions.save', 'common:nav.home', 'tickets:list.empty', 'tickets:title']);
  });

  it('takes a plural by its name', () => {
    expect(named(`const { t } = useTranslation('tickets'); t('list.rows', { count: 2 })`)).toEqual(['tickets:list.rows']);
  });

  it('takes every text that a put together key can mean', () => {
    expect(named('i18n.t(/* i18n-dynamic */ `tickets:chip.${state}`)')).toEqual(['tickets:chip.*']);
    expect(named('i18n.t(/* i18n-dynamic */ `tickets:list.rows_${state}`)')).toEqual(['tickets:list.rows_*']);
    expect(named("useTranslation('tickets'); t(/* i18n-dynamic */ 'chip.' + state)")).toEqual(['tickets:chip.*']);
  });

  it('puts the value of a constant in its place', () => {
    expect(named("const K = 'tickets:list'; i18n.t(/* i18n-dynamic */ `${K}.empty`)")).toEqual(['tickets:list.empty']);
    expect(named("const K = 'chip'; useTranslation('tickets'); t(/* i18n-dynamic */ `${K}.${state}`)")).toEqual(['tickets:chip.*']);
    // Another file can put anything behind a constant that leaves this one.
    expect(named("export const K = 'tickets:list'; i18n.t(/* i18n-dynamic */ `${K}.empty`)")).toEqual(['tickets:list', 'tickets:list.empty']);
    expect(named("const K = 'tickets:list'; part(K)")).toEqual(['tickets:list']);
  });

  it('takes the groups that stand in a list as single words, when the file puts one of them before a dot', () => {
    expect(named("const GROUPS = { a: 'chip' }; useTranslation('tickets'); t(/* i18n-dynamic */ `${GROUPS[x]}.${y}`)")).toEqual(['tickets:chip']);
  });

  it('follows a choice between two words inside a key', () => {
    expect(named("i18n.t(/* i18n-dynamic */ `tickets:${x ? 'chip' : 'list'}.${y}`)")).toEqual(['tickets:chip.*', 'tickets:list.*']);
  });

  it('takes a name that has a colon in it', () => {
    const all = { billing: { reasons: { 'pending:skip': 'Skipped' } } };
    expect(namedTexts("export const KEYS = { skip: 'reasons.pending:skip' }", 'x.ts', all)).toEqual(['billing:reasons.pending:skip']);
    expect(pickTexts(['billing:reasons.pending:skip'], all)).toEqual(all);
  });

  it('takes the loose texts of its catalogues when a whole key comes from a variable', () => {
    expect(named("useTranslation('tickets'); t(/* i18n-dynamic */ warning); t(/* i18n-dynamic */ row.key)")).toEqual(['common:*', 'tickets:*']);
  });

  it('takes the loose texts of a catalogue when only its name is known, because a longer key stands written somewhere', () => {
    expect(named('i18n.t(/* i18n-dynamic */ `errors:${code}`)')).toEqual(['errors:*']);
    expect(pickTexts(['errors:*', 'tickets:*'], SMALL)).toEqual({ errors: { NOT_FOUND: 'Gone' }, tickets: { title: 'Tickets' } });
    expect(named("const KEYS = { a: 'list.empty' }; i18n.t(/* i18n-dynamic */ `tickets:${KEYS[x]}`)")).toEqual(['tickets:*', 'tickets:list.empty']);
  });

  it('finds the keys of a list that another file translates', () => {
    expect(named("export const ENTRIES = [{ labelKey: 'list.empty' }, { labelKey: 'nav.home' }]")).toEqual(['common:nav.home', 'tickets:list.empty']);
  });

  it('is not misled by a permission, by an address or by a word', () => {
    expect(named("can('tickets:write'); fetch('/list/empty'); const kind = ['nav', 'chip'];")).toEqual([]);
  });

  it('names nothing for a file that reads no text, and does not see what stands in a comment', () => {
    expect(named('export const a = 1;')).toEqual([]);
    expect(named("// t('tickets:list.empty')\nexport const a = 1;")).toEqual([]);
  });
});

describe('the texts that a page hands to an island', () => {
  const page = `---
import Crumbs from '../../components/layout/Crumbs';
import { Still } from '@/components/Still';
const items = [{ labelKey: 'tickets:list.empty' }, { labelKey: 'common:nav.home' }, { labelKey: 'nobody:knows.this' }];
---
<Layout titleKey="titles.x"><Crumbs items={items} client:load /><Still words="tickets:title" /></Layout>`;

  it('belong to the components that come alive there, because nothing of the page itself does', () => {
    expect(namedByPage(page, 'pages/devices/groups.astro', SMALL)).toEqual({ 'components/layout/Crumbs': ['common:nav.home', 'tickets:list.empty', 'tickets:title'] });
  });

  it('are found in the pages of today', () => {
    const found = pagesTexts(catalogues());
    expect(found['components/layout/Breadcrumbs']).toContain('devices:deviceDetailPage.devices');
  });
});

describe('the texts behind the names', () => {
  it('are the text, its plural forms, a group, the beginning of a name or everything', () => {
    expect(pickTexts(['common:nav.home', 'tickets:list.rows', 'errors:*'], SMALL)).toEqual({
      common: { nav: { home: 'Home' } },
      tickets: { list: { rows_one: '1 row', rows_other: '{{count}} rows' } },
      errors: { NOT_FOUND: 'Gone' },
    });
    expect(pickTexts(['tickets:chip', 'tickets:list.rows_*', 'tickets:title'], SMALL)).toEqual({
      tickets: { chip: { late: 'Late' }, list: { rows_one: '1 row', rows_other: '{{count}} rows' }, title: 'Tickets' },
    });
  });
});

describe('the store of the loaded texts', () => {
  it('is the one that i18next reads, so a part that loads later has its texts at once', () => {
    expect(i18n.exists('trialOnly:part.hello')).toBe(false);
    addTexts({ trialOnly: { part: { hello: 'Hello' } } });
    expect(i18n.t('trialOnly:part.hello')).toBe('Hello');
    addTexts({ trialOnly: { part: { bye: 'Bye' }, loose: 'Loose' } });
    expect(['part.hello', 'part.bye', 'loose'].map((key) => i18n.t(`trialOnly:${key}`))).toEqual(['Hello', 'Bye', 'Loose']);
    delete (englishTexts as Record<string, unknown>).trialOnly;
  });

  it('says which catalogues are new', () => {
    const told: string[] = [];
    onTextsAdded(() => told.push(Object.keys(englishTexts).includes('trialTold') ? 'new' : ''));
    addTexts({ trialTold: { a: 'A' } });
    addTexts({ trialTold: { b: 'B' } });
    expect(told).toEqual(['new']);
    delete (englishTexts as Record<string, unknown>).trialTold;
  });
});

describe('the files of the web application', () => {
  const real = catalogues();

  it('name every text whose whole address stands in one of their calls', () => {
    const missed: string[] = [];
    for (const rel of listSourceFiles(['.ts', '.tsx'])) {
      const source = readFileSync(join(WEB_SRC, rel), 'utf8');
      const texts = pickTexts(namedTexts(source, rel, real), real);
      const has = (ns: string, key: string) => key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], texts[ns]) !== undefined;
      for (const [, ns, key] of source.matchAll(/\bt\(\s*(?:\/\*[^*]*\*\/\s*)?['"](\w+):(\w[\w.-]*\w)['"]/g)) {
        if (!has(ns, key) && !has(ns, `${key}_other`)) missed.push(`${rel}: ${ns}:${key}`);
      }
    }
    expect(missed).toEqual([]);
  }, 60_000);
});
