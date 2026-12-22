/**
 * CONTRACT TEST — every contact writer stamps created_via.
 *
 * `contacts.created_via` defaults to 'unknown' in the database only so old
 * processes keep working during a deploy. Every writer in the current code must
 * say where the contact came from. A direct `insert(contacts)` is allowed only
 * in the three contact-service files, and every `.values({...})` they issue must
 * name `createdVia`. Every other writer goes through `createContact`,
 * `linkLoginToContact` or the compat helpers, whose `createdVia` parameter is
 * required by the type system.
 *
 * Plain unit test — reads the source tree only (comments stripped).
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';

const SRC = resolve(import.meta.dirname, '..');
const EE = resolve(import.meta.dirname, '../../../../ee');

const ALLOWED_WRITERS = [
  'services/contacts/crud.ts',
  'services/contacts/import.ts',
  'services/contacts/compat.ts',
];

function isDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name === '__snapshots__') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

const INSERT_SOURCE = String.raw`insert\(\s*(schema\.)?contacts\s*\)`;

/** The text of the `{ ... }` literal opening at `open`, up to its matching close brace. */
function braceBody(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(open, i + 1);
  }
  throw new Error('unbalanced braces after insert(contacts).values(');
}

describe('contacts.created_via writers', () => {
  const files = [...walk(SRC), ...(isDir(EE) ? walk(EE) : [])].map((file) => ({
    path: file.startsWith(EE) ? `ee/${relative(EE, file)}` : relative(SRC, file),
    text: stripComments(readFileSync(file, 'utf8')),
  }));
  const writers = files.filter((f) => new RegExp(INSERT_SOURCE).test(f.text));

  it('direct insert(contacts) appears only in the allowed contact-service files', () => {
    expect(writers.map((f) => f.path).sort()).toEqual([...ALLOWED_WRITERS].sort());
  });

  it('every .values({...}) after such an insert names createdVia', () => {
    expect(writers.length).toBeGreaterThan(0);
    for (const file of writers) {
      const matches = [...file.text.matchAll(new RegExp(INSERT_SOURCE, 'g'))];
      expect(matches.length, `${file.path} has no insert(contacts)`).toBeGreaterThan(0);
      for (const m of matches) {
        const after = file.text.slice(m.index! + m[0].length);
        const values = /^\s*\.values\(\s*(?=\{)/.exec(after);
        expect(values, `${file.path}: insert(contacts) not followed by .values({ ... })`).not.toBeNull();
        const body = braceBody(after, values![0].length);
        expect(body, `${file.path}: .values({...}) must name createdVia`).toMatch(/\bcreatedVia\b/);
      }
    }
  });
});
