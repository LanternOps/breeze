/**
 * #14566: winget package ids may contain "+" (Notepad++.Notepad++). Every
 * validator that gates a winget id on its way to the agent accepts it, and
 * still refuses anything a shell or winget's flag parser could read.
 *
 * The agent (Go) and web copies cannot be imported here, so their pattern
 * literals are read from disk and compared character by character with the
 * API's WINGET_PACKAGE_ID_RE. The release-test runner is narrower on purpose
 * (it builds a remote shell command); its own test pins that.
 *
 * Plain unit test: no database.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { softwareActionPayloadSchema } from '../services/softwareActionPayload';
import { softwareToolSchemas } from '../services/aiToolSchemasSoftware';
import {
  installMethodBodySchema,
  validatePackageIdForKind,
  WINGET_PACKAGE_ID_RE,
} from '../services/softwareInstallMethodSchemas';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

const PLUS_ID = 'Notepad++.Notepad++';
const VALID = [PLUS_ID, 'Mozilla.Firefox', '7zip.7zip', 'A-b_c.1', 'Vendor.App+'];
const HOSTILE = [
  'Bad ID',
  'Bad;ID',
  'Bad&ID',
  'Bad|ID',
  'Bad"ID',
  "Bad'ID",
  'Bad`ID',
  'Bad$ID',
  '$(calc)',
  '-Leading.Dash',
  '+Leading.Plus',
  '.Leading.Dot',
  'Bad>ID',
  'Bad%ID',
  'Bad(ID)',
  'Bad\nID',
  'Ünicode.Id',
];

const validators: Array<[string, (id: string) => boolean]> = [
  ['WINGET_PACKAGE_ID_RE', (id) => WINGET_PACKAGE_ID_RE.test(id)],
  ['validatePackageIdForKind(winget)', (id) => validatePackageIdForKind('winget', id) === null],
  [
    'installMethodBodySchema',
    (id) => installMethodBodySchema.safeParse({ platform: 'windows', kind: 'winget', packageId: id }).success,
  ],
  ['softwareActionPayloadSchema', (id) => softwareActionPayloadSchema.safeParse({ name: 'App', packageId: id }).success],
  [
    'manage_device_software tool schema',
    (id) =>
      softwareToolSchemas.manage_device_software.safeParse({
        action: 'update',
        deviceId: '00000000-0000-4000-8000-000000000001',
        name: 'App',
        packageId: id,
      }).success,
  ],
];

describe.each(validators)('%s', (_name, accepts) => {
  it.each(VALID)('accepts %s', (id) => {
    expect(accepts(id)).toBe(true);
  });
  it.each(HOSTILE)('refuses %j', (id) => {
    expect(accepts(id)).toBe(false);
  });
});

/** Pulls the single winget pattern literal out of a source file and builds it as a JS RegExp. */
function patternFrom(path: string, matcher: RegExp): RegExp {
  const source = readFileSync(resolve(REPO, path), 'utf8');
  const match = source.match(matcher);
  if (!match) throw new Error(`winget package id pattern not found in ${path}`);
  // Go's `\-` inside a class means a literal "-", as it does in JS.
  return new RegExp(match[1]!);
}

const mirrors: Array<[string, RegExp]> = [
  ['agent patching', patternFrom('agent/internal/patching/winget_parse.go', /validWingetPkgID = regexp\.MustCompile\(`([^`]+)`\)/)],
  ['web lib', patternFrom('apps/web/src/lib/packageIdValidation.ts', /WINGET_PACKAGE_ID_RE = \/(.+)\/;/)],
];

describe('winget package id mirrors agree with the API', () => {
  const printable = Array.from({ length: 0x7f - 0x20 }, (_, i) => String.fromCharCode(0x20 + i));

  it.each(mirrors)('%s: same verdict for every printable ASCII character, first and later position', (_name, re) => {
    for (const ch of printable) {
      expect(re.test(ch), `first ${JSON.stringify(ch)}`).toBe(WINGET_PACKAGE_ID_RE.test(ch));
      expect(re.test(`a${ch}`), `later ${JSON.stringify(ch)}`).toBe(WINGET_PACKAGE_ID_RE.test(`a${ch}`));
    }
    expect(re.test(PLUS_ID)).toBe(true);
  });
});
