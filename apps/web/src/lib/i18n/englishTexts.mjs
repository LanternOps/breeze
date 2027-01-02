import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path/posix';
import { fileURLToPath } from 'node:url';

// Vite plugin: a module brings the English texts it uses (all 40 files are 2.6 MB).
//
// It reads the namespaces a source file names and adds an import of their texts
// to that file. A static import runs before the module that has it, so a
// component cannot render before its texts are there: no loading state, no raw
// key, and a failed download fails like any other chunk of that component.
//
//   useTranslation('devices'), ns: 'devices', ns="devices"  -> the whole file
//   'devices:list.title', `devices:list.${x}`               -> the texts that start so
//
// `common` and `pages` come with ./index.ts, which names them. The server gets
// every file there. `englishTexts.test.ts` holds the source to forms this reads.

const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url).replaceAll('\\', '/')), '..', '..');
const englishDir = path.join(srcDir, 'locales/en');
const runtime = path.join(srcDir, 'lib/i18n/index.ts');
const register = path.join(srcDir, 'lib/i18n/english.ts');
const ID = 'virtual:english/';

export const NAMESPACES = readdirSync(englishDir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));

const names = NAMESPACES.join('|');
const WHOLE = /\b(?:(?:useTranslation|getFixedT)\s*(?:<[^>]*>)?\((?:[^()]|\([^()]*\))*\)|(?:ns|namespace|defaultNS)\b['"]?\s*[=:]\s*\{?\s*(?:\[[^\]]*\]|['"`]\w+['"`]))/g;
const NAME = new RegExp(`['"\`](${names})['"\`]`, 'g');
// The key can be all variable: `errors:${code}`, 'errors:' + code.
const KEY = new RegExp(`['"\`](${names}):([\\w.-]+|(?=\\$\\{|['"]\\s*\\+))`, 'g');

const englishFile = (ns) => path.join(englishDir, `${ns}.json`);

/** The part of `texts` whose dotted key starts with one of `starts`, plurals (`key_one`) included. */
function pick(texts, starts, at = '') {
  const picked = {};
  for (const [name, value] of Object.entries(texts)) {
    const key = at + name;
    if (typeof value === 'string') {
      if (starts.some((start) => key.startsWith(start))) picked[name] = value;
    } else {
      const inner = pick(value, starts, `${key}.`);
      if (Object.keys(inner).length > 0) picked[name] = inner;
    }
  }
  return picked;
}

/** What a source file needs: `whole` namespaces, and `some` texts of others. */
export function englishTextsOf(file) {
  const source = file.replace(/^\s*(?:\/\/|\*).*$/gm, ''); // no comment lines
  const whole = new Set([...source.matchAll(WHOLE)].flatMap(([use]) => [...use.matchAll(NAME)].map((m) => m[1])));
  const starts = {};
  for (const [, ns, start] of source.matchAll(KEY)) {
    if (start === '') whole.add(ns);
    else (starts[ns] ??= []).push(start);
  }
  /** @type {Record<string, object>} */
  const some = {};
  for (const [ns, list] of Object.entries(starts)) {
    if (whole.has(ns) || ns === 'common' || ns === 'pages') continue;
    const texts = pick(JSON.parse(readFileSync(englishFile(ns), 'utf8')), list);
    if (Object.keys(texts).length > 0) some[ns] = texts;
  }
  return { whole: [...whole], some };
}

export function englishTexts() {
  return {
    name: 'breeze:english-texts',
    enforce: 'pre',
    transform(code, id, options) {
      // Not for a test file: it would hide a text that the component does not bring.
      if (!id.startsWith(srcDir) || !/(?<!\.test)\.tsx?$/.test(id)) return null;
      if (options?.ssr && id !== runtime) return null;
      const { whole, some } = options?.ssr ? { whole: NAMESPACES, some: {} } : englishTextsOf(code);
      const wanted = whole.filter((ns) => id === runtime || (ns !== 'common' && ns !== 'pages'));
      if (Object.keys(some).length > 0) wanted.push(path.relative(srcDir, id));
      // Last, so that no line moves.
      return wanted.length > 0 ? { code: code + wanted.map((name) => `\nimport '${ID}${name}';`).join(''), map: null } : null;
    },
    resolveId: (id) => (id.startsWith(ID) ? `\0${id}` : null),
    load(id) {
      if (!id.startsWith(`\0${ID}`)) return null;
      const name = id.slice(ID.length + 1);
      const head = `import { addEnglish } from ${JSON.stringify(register)};\n`;
      if (NAMESPACES.includes(name)) {
        return `${head}import texts from ${JSON.stringify(englishFile(name))};\naddEnglish('${name}', texts);`;
      }
      const file = path.join(srcDir, name);
      const { some } = englishTextsOf(readFileSync(file, 'utf8'));
      for (const source of [file, ...Object.keys(some).map(englishFile)]) this.addWatchFile(source);
      return head + Object.entries(some).map(([ns, texts]) => `addEnglish('${ns}', ${JSON.stringify(texts)});`).join('\n');
    },
  };
}
