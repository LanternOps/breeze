/**
 * Guard: every button, link and field has a name for a screen reader, and the
 * name comes from the language files.
 *
 * What counts is in `controlNames.ts`. Today's places are in
 * `baselines/controls-have-names.txt`, one line per component and kind with the
 * number of places: `path component kind count`. The list only gets shorter.
 * A component that moved to another file or got another name takes its line along.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { placeLines, scanControlNames, type Place, type Scan } from './controlNames';
import { listSourceFiles, readBaseline, WEB_SRC } from './uiCoherenceGuard';

const NAME = 'controls-have-names';
/** Parts that only tests mount. */
const TEST_PARTS = /test(?:Utils|Host|Helpers|Kit|Fixtures)\.tsx?$/i;

const ADVICE: Record<Place['kind'], string> = {
  control: 'Give this button or link an aria-label from the language files, or text that can be seen',
  field: 'Tie this field to its label with id and htmlFor, or give it an aria-label from the language files',
  english: 'Move this name into the language files and read it with t(); the name of a product goes into NOT_A_WORD in controlNames.ts',
};

function split(line: string): { key: string; count: number } {
  const at = line.lastIndexOf(' ');
  return { key: line.slice(0, at), count: Number(line.slice(at + 1)) };
}

/** One sentence for each line that differs; empty means the guard holds. */
function compare(places: readonly Place[], baseline: readonly string[]): string[] {
  const allowed = new Map(baseline.map((line) => [split(line).key, split(line).count]));
  const found = new Map(placeLines(places).map((line) => [split(line).key, split(line).count]));
  const problems: string[] = [];
  for (const [key, count] of found) {
    const before = allowed.get(key) ?? 0;
    if (count <= before) continue;
    const here = places.filter((p) => `${p.rel} ${p.component} ${p.kind}` === key);
    const known = before ? `, ${before} of these ${count} ${before === 1 ? 'is' : 'are'} on the list already` : '';
    problems.push(`${ADVICE[here[0].kind]} (do not add it to baselines/${NAME}.txt${known}):\n${here.map((p) => `  ${p.rel}:${p.line}  ${p.snippet}`).join('\n')}`);
  }
  for (const [key, before] of allowed) {
    const count = found.get(key) ?? 0;
    if (count >= before) continue;
    problems.push(`In baselines/${NAME}.txt, ${count ? `change this line to end in ${count}` : 'delete this line'}, because the places were corrected:\n  ${key} ${before}`);
  }
  return problems;
}

/** Scans `component.tsx` with this JSX in a component, beside the other files. */
function scan(jsx: string, { before = '', files = {} }: { before?: string; files?: Record<string, string> } = {}): Scan {
  const source = `
    import { X, Plus, Loader2 } from 'lucide-react';
    import { useForm } from 'react-hook-form';
    import { Switch } from '@/components/shared/Switch';
    import HashLink from '@/components/shared/HashLink';
    ${before}
    export function Sample({ id, label, children, ...rest }) {
      const { t } = useTranslation('common');
      return <div>${jsx}</div>;
    }`;
  return scanControlNames(
    new Map(Object.entries({
      'component.tsx': source,
      'components/shared/Switch.tsx': 'export function Switch({ ariaLabel }) { return <button aria-label={ariaLabel} />; }',
      'components/shared/HashLink.tsx': 'export default function HashLink({ children, ...rest }) { return <a {...rest}>{children}</a>; }',
      ...files,
    })),
    ['component.tsx'],
  );
}
const kinds = (result: Scan) => result.places.map((p) => p.kind);

describe('controls-have-names', () => {
  it('has no new place without a name and no corrected place on the list', () => {
    const files = listSourceFiles(['.ts', '.tsx']).filter((rel) => !TEST_PARTS.test(rel));
    const result = scanControlNames(new Map(files.map((rel) => [rel, readFileSync(join(WEB_SRC, rel), 'utf8')])));
    expect(result.checked).toBeGreaterThan(5_000);

    const baseline = readBaseline(NAME);
    expect(baseline, `baselines/${NAME}.txt must be sorted with no line twice`).toEqual([...new Set(baseline)].sort());
    expect(compare(result.places, baseline).join('\n\n')).toBe('');
  }, 20_000);

  describe('buttons and links', () => {
    it.each([
      ['an icon', '<button onClick={close}><X className="h-4 w-4" /></button>'],
      ['nothing', '<button role="switch" aria-checked={on} />'],
      ['a mark made of an empty element', '<button><span className={on ? "a" : "b"} /></button>'],
      ['one icon or another', '<button>{busy ? <Loader2 /> : <Plus />}</button>'],
      ['an icon now and then', '<button>{on && <X />}</button>'],
      ['a symbol', '<button>×</button>'],
      ['an svg', '<a href="/x"><svg viewBox="0 0 1 1"><path /></svg></a>'],
      ['a picture without words', '<a href="/x"><img src="a.png" alt="" /></a>'],
      ['words that are hidden from a screen reader', '<button><span aria-hidden="true">{label}</span></button>'],
      ['words that only a wide window shows', '<button><Plus /><span className="hidden sm:inline">{t("add")}</span></button>'],
      ['an empty name', '<button aria-label=""><X /></button>'],
      ['a name that is undefined', '<button aria-label={undefined}><X /></button>'],
      ['an input that is a button', '<input type="button" onClick={go} />'],
      ['a switch of the kit', '<Switch checked={on} onToggle={toggle} />'],
      ['a link of the kit', '<HashLink hash="a"><X /></HashLink>'],
      ['properties that do not name it', '<button {...(on ? { "data-testid": "a" } : {})}><X /></button>'],
    ])('reports one that shows %s', (_what, jsx) => {
      expect(kinds(scan(jsx))).toEqual(['control']);
    });

    it('follows an icon through a constant and through a component', () => {
      expect(kinds(scan('<button><Icon /></button>', { before: 'const Icon = open ? X : Plus;' }))).toEqual(['control']);
      expect(kinds(scan('<button><Spinner /></button>', { before: 'function Spinner() { return <Loader2 />; }' }))).toEqual(['control']);
    });

    it.each([
      ['text', '<button>{t("save")}</button>'],
      ['an icon and text', '<button><Plus /> {t("add")}</button>'],
      ['text for a screen reader only', '<button><X /><span className="sr-only">{t("close")}</span></button>'],
      ['an aria-label', '<button aria-label={t("close")}><X /></button>'],
      ['an aria-labelledby', '<button aria-labelledby="title"><X /></button>'],
      ['a title', '<button title={t("close")}><X /></button>'],
      ['an icon with a name', '<button><X aria-label={t("close")} /></button>'],
      ['a picture with words', '<a href="/x"><img src="a.png" alt={name} /></a>'],
      ['a submit button of the browser', '<input type="submit" />'],
      ['a switch of the kit with a name', '<Switch ariaLabel={t("on")} checked onToggle={toggle} />'],
      ['a button that is hidden', '<button aria-hidden="true" tabIndex={-1} />'],
      ['a place to jump to', '<a id="top" />'],
      ['a label around a switch', '<label>{t("on")}<button role="switch" /></label>'],
      ['a label that names the id of a switch', '<label htmlFor="on">{t("on")}</label><button id="on" role="switch" />'],
    ])('passes %s', (_what, jsx) => {
      expect(scan(jsx)).toMatchObject({ places: [], undecided: [] });
    });
  });

  describe('fields', () => {
    it.each([
      ['a placeholder only', '<input placeholder={t("search")} />'],
      ['a label beside it', '<label>{t("name")}</label><input value={v} />'],
      ['an id that no label names', '<label htmlFor="a">{t("name")}</label><input id="b" />'],
      ['a select', '<select value={v}><option>{t("all")}</option></select>'],
      ['a textarea', '<textarea value={v} />'],
      ['a field of react-hook-form', '<input {...register("name")} />'],
      ['a label around it that says nothing', '<label><Plus /><input type="file" /></label>'],
      ['a title', '<input title={t("name")} />'],
      ['a loop', '{rows.map((row) => <input key={row.id} type="checkbox" />)}'],
    ])('reports %s', (_what, jsx) => {
      expect(kinds(scan(jsx))).toEqual(['field']);
    });

    it.each([
      ['a label around it', '<label>{t("name")}<input /></label>'],
      ['a label around it, deeper', '<label><span>{t("name")}</span><div><input /></div></label>'],
      ['a label that names its id', '<label htmlFor="a">{t("name")}</label><input id="a" />'],
      ['the same id in two forms', '<label htmlFor={`${id}-a`}>{t("name")}</label><input id={`${id}-a`} />'],
      ['an id in a loop', '{rows.map((r) => <p><label htmlFor={`f-${r.id}`}>{r.name}</label><input id={`f-${r.id}`} /></p>)}'],
      ['an aria-label', '<input aria-label={t("search")} />'],
      ['an aria-labelledby', '<select aria-labelledby={id} />'],
      ['a hidden field', '<input type="hidden" value={v} />'],
      ['a field that is not shown', '<input type="file" className="hidden" />'],
    ])('passes %s', (_what, jsx) => {
      expect(scan(jsx)).toMatchObject({ places: [], undecided: [] });
    });

    it('follows a component that draws the label, also from another file', () => {
      const before = "import { Field } from './field';";
      const around = 'export const Field = ({ label, children }) => <label>{label}{children}</label>;';
      const beside = 'export const Field = ({ label, children }) => <div><label>{label}</label>{children}</div>;';
      const jsx = '<Field label={t("name")}><input /></Field>';
      expect(scan(jsx, { before, files: { 'field.tsx': around } })).toMatchObject({ places: [], undecided: [] });
      expect(kinds(scan(jsx, { before, files: { 'field.tsx': beside } }))).toEqual(['field']);
    });

    it('follows a component that is put inside a label where it is used', () => {
      const own = (use: string) => scanControlNames(new Map([
        ['money.tsx', 'export function Money() { return <input />; }'],
        ['page.tsx', `import { Money } from './money'; export function Page() { return ${use}; }`],
      ]));
      expect(own('<label>{t("price")}<Money /></label>').places).toEqual([]);
      expect(kinds(own('<div><Money /></div>'))).toEqual(['field']);
    });

    it('finds the use of a component under another name and behind memo', () => {
      const own = (money: string) => scanControlNames(new Map([
        ['money.tsx', `import { memo } from 'react'; function Money() { return <input />; } ${money}`],
        ['page.tsx', `import Price from './money'; export function Page() { return <label>{t("price")}<Price /></label>; }`],
      ])).places;
      expect(own('export default Money;')).toEqual([]);
      expect(own('export default memo(Money);')).toEqual([]);
    });

    it('gives the same answer for components that draw each other, whatever comes first', () => {
      const a = ['a.tsx', `import { B } from './b'; export function A() { return <div><input /><B /></div>; }`] as const;
      const b = ['b.tsx', `import { A } from './a'; export function B() { return <div><input /><A /></div>; }`] as const;
      const page = ['page.tsx', `import { A } from './a'; export function Page() { return <label>{t("price")}<A /></label>; }`] as const;
      for (const order of [[a, b, page], [b, a, page], [page, b, a]]) expect(scanControlNames(new Map(order)).places).toEqual([]);
    });

    it('checks a field that a component of the policy tabs draws', () => {
      const before = "import { NumberInput } from '@/components/configurationPolicies/featureTabs/DraftInputs';";
      const files = { 'components/configurationPolicies/featureTabs/DraftInputs.tsx': 'export function NumberInput({ value, ...rest }) { return <input {...rest} />; }' };
      expect(kinds(scan('<label>{t("days")}</label><NumberInput value={v} />', { before, files }))).toEqual(['field']);
      expect(scan('<label htmlFor="d">{t("days")}</label><NumberInput id="d" value={v} />', { before, files }).places).toEqual([]);
      expect(scan('<label>{t("days")}<NumberInput value={v} /></label>', { before, files }).places).toEqual([]);
    });

    it('follows a constant and a helper into the label', () => {
      const own = (body: string) => kinds(scanControlNames(new Map([['page.tsx', `export function Page() { ${body} }`]])));
      expect(own('const box = <input />; return <label>{t("name")}{box}</label>;')).toEqual([]);
      expect(own('const box = <input />; return <div>{box}</div>;')).toEqual(['field']);
      expect(own('const draw = () => <input />; return <div>{draw()}</div>;')).toEqual(['field']);
    });
  });

  describe('names written in the code', () => {
    it.each([
      ['an aria-label', '<button aria-label="Close"><X /></button>'],
      ['an aria-label with a value in it', '<button aria-label={`Remove ${name}`}><X /></button>'],
      ['one of two', '<button aria-label={on ? "Hide" : t("show")}><X /></button>'],
      ['a title that is the only name', '<button title="Close"><X /></button>'],
      ['the text of a button', '<button><Plus /> Add device</button>'],
      ['the name of a field', '<input aria-label="Search" />'],
      ['the text of a label', '<label>Device name<input /></label>'],
      ['the name of a switch of the kit', '<Switch ariaLabel="Turn on" checked onToggle={toggle} />'],
    ])('reports %s', (_what, jsx) => {
      expect(kinds(scan(jsx))).toEqual(['english']);
    });

    it.each([
      ['a name of a product', '<button>PowerShell</button>'],
      ['a name of an integration', '<button>QuickBooks</button>'],
      ['a unit', '<label>ms<input /></label>'],
      ['an abbreviation', '<button>CSV</button>'],
      ['an address', '<a href="https://docs.example.com">docs.example.com</a>'],
      ['a key', '<button aria-label={t("actions.close")}><X /></button>'],
      ['a class name', '<button className="text-sm">{t("save")}</button>'],
    ])('passes %s', (_what, jsx) => {
      expect(scan(jsx).places).toEqual([]);
    });
  });

  describe('what the parser cannot decide', () => {
    it.each([
      ['spread', '<button {...rest}><X /></button>'],
      ['spread', '<input {...rest} />'],
      ['content', '<button>{children}</button>'],
      ['content', '<button>{open && t("close")}</button>'],
      ['content', '<Trans components={{ link: <a href="/x" /> }} />'],
      ['id', '<input id={id} />'],
      ['id', '{fields.map((f) => { const { id: own } = useField(f); return <input id={own} />; })}'],
      ['wrapper', '<Unknown label={label}><input /></Unknown>'],
      ['wrapper', '{row(t("name"), <input />)}'],
      ['wrapper', '{[{ label, control: <input /> }].map((f) => <label>{f.label}{f.control}</label>)}'],
    ])('leaves it out and says why: %s', (reason, jsx) => {
      const result = scan(jsx);
      expect(result.places).toEqual([]);
      expect(result.undecided.map((u) => u.reason)).toEqual([reason]);
    });
  });

  describe('the list', () => {
    const place = (line: number): Place => ({ rel: 'a.tsx', line, kind: 'field', component: 'A', snippet: '<input />' });

    it('fails on a new place and says what to do', () => {
      expect(compare([place(3)], [])).toEqual([expect.stringMatching(/^Tie this field to its label.*\n {2}a\.tsx:3 {2}<input \/>$/)]);
      const second = compare([place(3), place(9)], ['a.tsx A field 1']);
      expect(second).toEqual([expect.stringContaining('1 of these 2 is on the list already')]);
      expect(second[0]).toContain('a.tsx:9');
    });

    it('fails until a corrected place is taken out', () => {
      expect(compare([], ['a.tsx A field 1'])).toEqual([expect.stringContaining('delete this line')]);
      expect(compare([place(3)], ['a.tsx A field 2'])).toEqual([expect.stringContaining('end in 1')]);
      expect(compare([place(3)], ['a.tsx A field 1'])).toEqual([]);
    });
  });
});
