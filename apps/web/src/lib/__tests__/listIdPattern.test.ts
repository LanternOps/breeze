/**
 * Guard: every list id the shared list stores preferences under matches the
 * shared `LIST_ID_PATTERN`, which `PATCH /users/me/preferences/lists/:listId`
 * validates. An id outside it is answered 400, so the list's column, page-size
 * and sort choices never reach the account and the user sees the save-failed
 * toast.
 *
 * Collects, from non-test sources under apps/web/src:
 * - every `*_LIST_ID` / `LIST_ID` constant assigned a string literal;
 * - every `listId=` prop: a string literal, a template literal (each `${…}`
 *   checked as one lowercase letter, so the fixed parts are what is tested), or
 *   an identifier resolved against the constants above.
 * An identifier that resolves to nothing fails, so a new id cannot slip past.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LIST_ID_PATTERN } from '@breeze/shared';
import { listSourceFiles, stripComments, WEB_SRC } from './uiCoherenceGuard';

/** A component's own `listId` prop passed straight on (DeviceListView → ObjectList). */
const PASS_THROUGH = new Set(['listId']);

interface Found {
  file: string;
  id: string;
}

function collect(): { ids: Found[]; unresolved: Found[] } {
  const sources = listSourceFiles(['.ts', '.tsx'])
    .filter((rel) => !/\.test\.tsx?$/.test(rel) && !rel.startsWith('lib/__tests__/'))
    .map((rel) => ({ rel, src: stripComments(readFileSync(join(WEB_SRC, rel), 'utf8')) }));

  const constants = new Map<string, Found[]>();
  const ids: Found[] = [];
  for (const { rel, src } of sources) {
    for (const m of src.matchAll(/\b(?:const|let)\s+(\w*LIST_ID)\s*(?::[^=]+)?=\s*(['"])([^'"]*)\2/g)) {
      const found = { file: rel, id: m[3]! };
      constants.set(m[1]!, [...(constants.get(m[1]!) ?? []), found]);
      ids.push(found);
    }
  }

  const unresolved: Found[] = [];
  for (const { rel, src } of sources) {
    for (const m of src.matchAll(/\blistId=(?:(['"])([^'"]*)\1|\{\s*(?:(['"])([^'"]*)\3|`([^`]*)`|([A-Za-z_$][\w$]*))\s*\})/g)) {
      const literal = m[2] ?? m[4];
      if (literal !== undefined) ids.push({ file: rel, id: literal });
      else if (m[5] !== undefined) ids.push({ file: rel, id: m[5].replace(/\$\{[^}]*\}/g, 'a') });
      else if (m[6] !== undefined && !PASS_THROUGH.has(m[6]) && !constants.has(m[6])) {
        unresolved.push({ file: rel, id: m[6] });
      }
    }
  }
  // The `listId: '...'` or `listId: `...`` of a HostedDeviceList's `list` object (a literal only).
  for (const { rel, src } of sources) {
    for (const m of src.matchAll(/\blistId:\s*(?:(['"])([^'"]+)\1|`([^`]+)`)/g)) {
      ids.push({ file: rel, id: m[2] ?? m[3]!.replace(/\$\{[^}]*\}/g, 'a') });
    }
  }
  return { ids, unresolved };
}

describe('list ids match the shared LIST_ID_PATTERN', () => {
  const { ids, unresolved } = collect();

  it('finds the list ids (control)', () => {
    const values = ids.map((f) => f.id);
    expect(values).toContain('devices');
    expect(values).toContain('patches.compliance');
    expect(values).toContain('remote-launcher-a');
    expect(values).toContain('onedrive.fleet');
  });

  it('every list id is one the preferences endpoint accepts', () => {
    const bad = ids.filter((f) => !LIST_ID_PATTERN.test(f.id)).map((f) => `${f.file}: ${f.id}`);
    expect(bad, `List ids must match ${LIST_ID_PATTERN} (packages/shared/src/validators/listPreferences.ts)`).toEqual([]);
  });

  it('every listId identifier resolves to a list-id constant', () => {
    expect(unresolved.map((f) => `${f.file}: ${f.id}`)).toEqual([]);
  });
});
