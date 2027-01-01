import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import localeFixture from '../fixtures/prompt-catalog/locale-negotiation.json';
import sanitizeFixture from '../fixtures/prompt-catalog/identity-name-sanitize.json';
import {
  PROMPT_IDENTITY_PROTOCOL_VERSION,
  PROMPT_IDENTITY_SUPPORT_VERSION,
  PROMPT_IDENTITY_TRAY_ICON_VERSION,
  promptIdentityBlockSchema,
  PROMPT_CATALOG,
  PROMPT_LOCALES,
  PromptCatalogError,
  PROMPT_RESERVED_BRANDS,
  PROMPT_RESERVED_BRAND_QUALIFIERS,
  isReservedPromptBrandName,
  negotiatePromptLocale,
  promptMessagePlaceholders,
  renderPromptMessage,
  sanitizePromptPartnerName,
  substitutePromptParams,
  type PromptLocale,
} from './index';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CATALOG_DIR = join(__dirname, 'catalog');
// go:embed cannot leave the agent module, so the catalog ships twice; the two
// copies are compared byte-for-byte from BOTH sides (cleanupRules precedent).
const AGENT_CATALOG_DIR = join(__dirname, '../../../../agent/internal/promptcatalog/catalog');

/** Problems with one catalog row; empty means the row is valid. */
function catalogRowProblems(byLocale: Record<string, string>): string[] {
  const problems: string[] = [];
  if (JSON.stringify(Object.keys(byLocale).sort()) !== JSON.stringify([...PROMPT_LOCALES].sort())) {
    problems.push('locales');
  }
  const enPlaceholders = JSON.stringify(promptMessagePlaceholders(byLocale.en ?? ''));
  for (const locale of PROMPT_LOCALES) {
    const text = byLocale[locale];
    if (text === undefined) continue;
    if (text.trim() === '' || text !== text.trim()) problems.push(`${locale}: empty or untrimmed`);
    if (/[<>]/.test(text)) problems.push(`${locale}: markup`);
    if (JSON.stringify(promptMessagePlaceholders(text)) !== enPlaceholders) problems.push(`${locale}: placeholders`);
  }
  return problems;
}

const catalogFiles = readdirSync(CATALOG_DIR).filter((f) => f.endsWith('.json')).sort();

describe('prompt catalog files', () => {
  it('registers every catalog file under its namespace', () => {
    expect(catalogFiles.map((f) => f.replace(/\.json$/, ''))).toEqual(Object.keys(PROMPT_CATALOG).sort());
    for (const file of catalogFiles) {
      const raw = JSON.parse(readFileSync(join(CATALOG_DIR, file), 'utf8'));
      expect(raw.namespace).toBe(file.replace(/\.json$/, ''));
    }
  });

  it('the agent embed copy is byte-identical (fix: cp packages/shared/src/promptCatalog/catalog/*.json agent/internal/promptcatalog/catalog/)', () => {
    const agentFiles = readdirSync(AGENT_CATALOG_DIR).filter((f) => f.endsWith('.json')).sort();
    expect(agentFiles).toEqual(catalogFiles);
    for (const file of catalogFiles) {
      expect(readFileSync(join(AGENT_CATALOG_DIR, file))).toEqual(readFileSync(join(CATALOG_DIR, file)));
    }
  });

  it('carries the Assist tray and first-run notice strings (#13240 W03)', () => {
    const common = PROMPT_CATALOG.common.messages as Record<string, Record<string, string>>;
    for (const key of [
      'tray.sendRequest',
      'tray.myRequests',
      'tray.thisComputer',
      'tray.tooltipNamed',
      'notify.firstRun.title',
      'notify.firstRun.titleGeneric',
      'notify.firstRun.body',
    ]) {
      expect(Object.keys(common[key] ?? {}), key).toEqual([...PROMPT_LOCALES]);
    }
    expect(common['tray.myRequests']!.en).toBe('My requests ({count})');
    expect(common['tray.tooltipNamed']!.en).toBe('{name} Support');
    expect(common['notify.firstRun.title']!.en).toBe('{name} Support is on this computer');
  });

  it('carries the request reply notice strings (#13240 W08)', () => {
    const common = PROMPT_CATALOG.common.messages as Record<string, Record<string, string>>;
    for (const key of ['notify.requestReply.title', 'notify.requestReply.titleGeneric', 'notify.requestReply.body']) {
      expect(Object.keys(common[key] ?? {}), key).toEqual([...PROMPT_LOCALES]);
    }
    expect(common['notify.requestReply.title']!.en).toBe('{name} replied to your request.');
    expect(common['notify.requestReply.body']!.en).toBe('Open your requests from the tray to read the reply.');
    // The title names the partner and nothing else; the generic title and the body take no parameter.
    for (const locale of PROMPT_LOCALES) {
      expect(common['notify.requestReply.title']![locale]!.match(/\{\w+\}/g), locale).toEqual(['{name}']);
      expect(common['notify.requestReply.titleGeneric']![locale], locale).not.toMatch(/\{/);
      expect(common['notify.requestReply.body']![locale], locale).not.toMatch(/\{/);
    }
  });

  it('carries the technician-started notice strings', () => {
    const common = PROMPT_CATALOG.common.messages as Record<string, Record<string, string>>;
    for (const [key, english] of Object.entries({
      'notify.requestStarted.title': 'Your IT team sent you a message',
      'notify.requestStarted.body': 'Open it to read and reply.',
    })) {
      const row = common[key];
      expect(Object.keys(row ?? {}), key).toEqual([...PROMPT_LOCALES]);
      expect(row!.en).toBe(english);
      for (const locale of PROMPT_LOCALES) {
        expect(row![locale], locale).not.toMatch(/[{}]/);
      }
    }
  });

  it('pins the eight locales', () => {
    expect([...PROMPT_LOCALES]).toEqual(['en', 'de-DE', 'es-419', 'fr-FR', 'fr-CA', 'it-IT', 'pt-BR', 'tr-TR']);
  });

  const rows = Object.entries(PROMPT_CATALOG).flatMap(([ns, file]) =>
    Object.entries(file.messages).map(([key, byLocale]) => ({ ns, key, byLocale: byLocale as Record<string, string> })),
  );

  it('has messages to check (a vacuous parity test is worse than none)', () => {
    expect(rows.length).toBeGreaterThanOrEqual(10);
  });

  it.each(rows)('$ns/$key passes the row check (8 locales, non-empty, no markup, en placeholders)', ({ byLocale }) => {
    expect(catalogRowProblems(byLocale)).toEqual([]);
  });

  it('the row check fails on a missing locale, an empty string, markup and a placeholder mismatch', () => {
    expect(catalogRowProblems({ en: 'Hide', 'de-DE': 'Ausblenden' })).toContain('locales');
    const full = Object.fromEntries(PROMPT_LOCALES.map((l) => [l, 'Hide {count}']));
    expect(catalogRowProblems(full)).toEqual([]);
    expect(catalogRowProblems({ ...full, 'tr-TR': ' ' })).toContain('tr-TR: empty or untrimmed');
    expect(catalogRowProblems({ ...full, 'it-IT': '<b>{count}</b>' })).toContain('it-IT: markup');
    expect(catalogRowProblems({ ...full, 'pt-BR': 'Ocultar {n}' })).toContain('pt-BR: placeholders');
  });
});

describe('negotiatePromptLocale (shared fixture with the Go agent)', () => {
  it('has a meaningful fixture', () => {
    const inputs = localeFixture.cases.map((c) => c.input);
    for (const required of ['en-GB', 'pt-PT', 'es-ES', 'fr-BE', 'zh-CN', '', 'fr_CA.UTF-8']) {
      expect(inputs).toContain(required);
    }
  });

  it.each(localeFixture.cases)('$input -> $expected', ({ input, expected }) => {
    expect(negotiatePromptLocale(input)).toBe(expected);
  });

  it('is total over non-strings', () => {
    expect(negotiatePromptLocale(undefined as unknown as string)).toBe('en');
  });
});

describe('sanitizePromptPartnerName (shared fixture with the Go agent and Assist)', () => {
  it('covers every spoofing class the plan names', () => {
    const names = sanitizeFixture.cases.map((c) => c.name).join('\n');
    for (const cls of [/override/, /zero-width|ZWJ/, /Microsoft/, /Windows/, /control/, /over-long/]) {
      expect(names).toMatch(cls);
    }
  });

  it.each(sanitizeFixture.cases)('$name', ({ input, expected }) => {
    expect(sanitizePromptPartnerName(input)).toBe(expected);
  });

  it('is total over non-strings', () => {
    expect(sanitizePromptPartnerName(null as unknown as string)).toBeNull();
  });

  // Not in the shared fixture: Go and Rust JSON decoders cannot carry a lone
  // surrogate (Go turns it into U+FFFD, which the fixture covers).
  it('strips a lone surrogate', () => {
    expect(sanitizePromptPartnerName('North\ud800wind')).toBe('Northwind');
  });

  // #10325: the reserved list is data; the Go mirror asserts the same lists.
  it('reserved brand lists match the shared fixture', () => {
    expect([...PROMPT_RESERVED_BRANDS]).toEqual(sanitizeFixture.reservedBrands.brands);
    expect([...PROMPT_RESERVED_BRAND_QUALIFIERS]).toEqual(sanitizeFixture.reservedBrands.qualifiers);
  });
});

describe('isReservedPromptBrandName (save-time check, #10325)', () => {
  it.each([
    'Microsoft',
    'Microsoft Support',
    '  windows   security ',
    'Apple Help Desk',
    'Ｍｉｃｒｏｓｏｆｔ',
    'Micro soft',
  ])('refuses %j', (name) => {
    expect(isReservedPromptBrandName(name)).toBe(true);
  });

  it.each([
    'Northwind IT',
    'Northwind Microsoft Partner',
    'Pineapple IT',
    '',
    '   ',
    // Rejected by the sanitizer for another reason (mixed scripts), not a reserved brand.
    'Місrosoft Support',
  ])('allows %j', (name) => {
    expect(isReservedPromptBrandName(name)).toBe(false);
  });

  it('agrees with the sanitizer on every fixture case', () => {
    for (const { input, expected, name } of sanitizeFixture.cases) {
      if (isReservedPromptBrandName(input)) expect(expected, name).toBeNull();
    }
  });

  it('is total over non-strings', () => {
    expect(isReservedPromptBrandName(undefined as unknown as string)).toBe(false);
  });
});

describe('promptIdentityBlockSchema (heartbeat contract with the Go agent)', () => {
  const FIXTURE_DIR = join(__dirname, '../fixtures/prompt-catalog');
  const blockFixtures = readdirSync(FIXTURE_DIR).filter((f) => f.startsWith('heartbeat-identity.')).sort();

  it('ships the set, minimal, support and cleared fixtures the agent decodes', () => {
    expect(blockFixtures).toEqual([
      'heartbeat-identity.cleared.json',
      'heartbeat-identity.minimal.json',
      'heartbeat-identity.set.json',
      'heartbeat-identity.support.json',
    ]);
  });

  it.each(blockFixtures)('%s parses', (file) => {
    const raw = JSON.parse(readFileSync(join(FIXTURE_DIR, file), 'utf8'));
    const result = promptIdentityBlockSchema.safeParse(raw);
    expect(result.success, JSON.stringify(result.error?.issues)).toBe(true);
    expect(result.data).toEqual(raw);
  });

  const valid = {
    state: 'set',
    scopeId: '0f1e2d3c4b5a69788796a5b4c3d2e1f0',
    partnerName: 'Northwind IT',
  } as const;

  it.each([
    ['an unsanitized partner name', { ...valid, partnerName: 'North‮wind' }],
    ['a partner name over 120 code points', { ...valid, partnerName: 'A'.repeat(121) }],
    ['an empty partner name', { ...valid, partnerName: '' }],
    ['a short scopeId', { ...valid, scopeId: 'abc' }],
    ['an upper-case scopeId', { ...valid, scopeId: '0F1E2D3C4B5A69788796A5B4C3D2E1F0' }],
    ['a named colour', { ...valid, primaryColor: 'red' }],
    ['a tray icon over 64 KiB', { ...valid, trayIcon: { sha256: 'a'.repeat(64), bytes: 65_537 } }],
    ['a zero-byte tray icon', { ...valid, trayIcon: { sha256: 'a'.repeat(64), bytes: 0 } }],
    ['an uppercase tray icon digest', { ...valid, trayIcon: { sha256: 'AB'.repeat(32), bytes: 42 } }],
    ['a short tray icon digest', { ...valid, trayIcon: { sha256: 'a'.repeat(63), bytes: 42 } }],
    ['inline tray icon bytes', { ...valid, trayIcon: { sha256: 'a'.repeat(64), bytes: 1, data: 'AA==' } }],
    ['an svg logo', { ...valid, logo: { sha256: 'a'.repeat(64), mime: 'image/svg+xml', bytes: 10 } }],
    ['a logo over 256 KB', { ...valid, logo: { sha256: 'a'.repeat(64), mime: 'image/png', bytes: 262_145 } }],
    ['extra keys on cleared', { state: 'cleared', scopeId: valid.scopeId }],
    ['an unknown state', { state: 'unset' }],
    ['an extra key on set (producer typo)', { ...valid, partner_name: 'Northwind IT' }],
    ['a 3-digit colour', { ...valid, primaryColor: '#abc' }],
    ['an 8-digit colour', { ...valid, primaryColor: '#11223344' }],
    ['a short logo sha256', { ...valid, logo: { sha256: 'a'.repeat(63), mime: 'image/png', bytes: 10 } }],
    ['a zero-byte logo', { ...valid, logo: { sha256: 'a'.repeat(64), mime: 'image/png', bytes: 0 } }],
    ['logo bytes inline (the heartbeat carries metadata only)', { ...valid, logo: { sha256: 'a'.repeat(64), mime: 'image/png', bytes: 1, data: 'AA==' } }],
    ['a name that is not NFKC-folded', { ...valid, partnerName: '\uff2dicrosoft' }],
    ['a reserved brand partner name (#10325)', { ...valid, partnerName: 'Microsoft Support' }],
    ['a support phone over 50 characters', { ...valid, support: { phone: '1'.repeat(51) } }],
    ['an empty support phone', { ...valid, support: { phone: '' } }],
    ['a support email that is not an email', { ...valid, support: { email: 'not-an-email' } }],
    ['an extra key in support', { ...valid, support: { phone: '555', fax: '1' } }],
    ['15 support hours entries', { ...valid, support: { hours: { timezone: 'UTC', days: Array.from({ length: 15 }, () => ({ day: 1, open: '08:00', close: '17:00' })) } } }],
    ['a support hours day of 0', { ...valid, support: { hours: { timezone: 'UTC', days: [{ day: 0, open: '08:00', close: '17:00' }] } } }],
    ['a support hours day of 8', { ...valid, support: { hours: { timezone: 'UTC', days: [{ day: 8, open: '08:00', close: '17:00' }] } } }],
    ['a support open time of 24:00', { ...valid, support: { hours: { timezone: 'UTC', days: [{ day: 1, open: '24:00', close: '17:00' }] } } }],
    ['a support close time without leading zero', { ...valid, support: { hours: { timezone: 'UTC', days: [{ day: 1, open: '08:00', close: '5:00' }] } } }],
    ['a support close time with bad minutes', { ...valid, support: { hours: { timezone: 'UTC', days: [{ day: 1, open: '08:00', close: '17:60' }] } } }],
    ['a support hours timezone over 64 characters', { ...valid, support: { hours: { timezone: 'A'.repeat(65), days: [] } } }],
  ])('refuses %s', (_label, block) => {
    expect(promptIdentityBlockSchema.safeParse(block).success).toBe(false);
  });

  it('accepts a name that mentions a brand next to the partner name (#10325)', () => {
    expect(promptIdentityBlockSchema.safeParse({ ...valid, partnerName: 'Northwind Microsoft Partner' }).success).toBe(true);
  });

  it('accepts a 120-code-point astral name', () => {
    expect(promptIdentityBlockSchema.safeParse({ ...valid, partnerName: '\u{1F680}'.repeat(120) }).success).toBe(true);
  });

  it('accepts 14 support hours entries and a 50-character phone', () => {
    const days = Array.from({ length: 14 }, () => ({ day: 1, open: '00:00', close: '23:59' }));
    expect(promptIdentityBlockSchema.safeParse({ ...valid, support: { phone: '1'.repeat(50), hours: { timezone: 'UTC', days } } }).success).toBe(true);
  });

  it('accepts tray icon metadata at the byte limit', () => {
    const block = { ...valid, trayIcon: { sha256: 'a'.repeat(64), bytes: 65_536 } };
    expect(promptIdentityBlockSchema.parse(block)).toEqual(block);
  });

  it('pins the capability version the agent advertises', () => {
    expect(PROMPT_IDENTITY_PROTOCOL_VERSION).toBe(1);
    expect(PROMPT_IDENTITY_SUPPORT_VERSION).toBe(1);
    expect(PROMPT_IDENTITY_TRAY_ICON_VERSION).toBe(1);
  });
});

describe('renderPromptMessage', () => {
  it('renders a key in a locale', () => {
    expect(renderPromptMessage('common', 'chrome.hide', 'de-DE')).toBe('Ausblenden');
  });

  it('substitutes named parameters', () => {
    expect(renderPromptMessage('common', 'chrome.notificationsCount', 'en', { count: '3' })).toBe('Notifications (3)');
  });

  it('never re-interprets a parameter value as a placeholder', () => {
    expect(renderPromptMessage('common', 'native.windowTitle', 'en', { partner: '{partner} {remaining}' })).toBe(
      '{partner} {remaining} · Message',
    );
  });

  function catalogError(fn: () => unknown): PromptCatalogError {
    try {
      fn();
    } catch (err) {
      expect(err).toBeInstanceOf(PromptCatalogError);
      return err as PromptCatalogError;
    }
    throw new Error('expected a PromptCatalogError');
  }

  it('errors on a missing parameter with code missing_param', () => {
    expect(catalogError(() => renderPromptMessage('common', 'native.windowTitle', 'en', {})).code).toBe('missing_param');
  });

  it('errors on an unknown key or namespace with code unknown_key', () => {
    expect(catalogError(() => renderPromptMessage('common', 'nope', 'en')).code).toBe('unknown_key');
    expect(catalogError(() => renderPromptMessage('nope' as never, 'chrome.hide', 'en')).code).toBe('unknown_key');
    // Prototype keys are not namespaces or keys.
    expect(catalogError(() => renderPromptMessage('toString' as never, 'chrome.hide', 'en')).code).toBe('unknown_key');
    expect(catalogError(() => renderPromptMessage('common', 'constructor', 'en')).code).toBe('unknown_key');
  });

  // #10190 W06: Assist pre-fills Request Support with this, in the session
  // prompt's locale, after "Report a problem" on the remote-session pill.
  it('renders the Report-a-problem draft with the session id in every locale', () => {
    expect(renderPromptMessage('common', 'chrome.remoteReportDraft', 'en', { sessionId: 's-1' })).toBe(
      'Problem with remote session s-1:',
    );
    expect(renderPromptMessage('common', 'chrome.remoteReportDraft', 'de-DE', { sessionId: 's-1' })).toBe(
      'Problem mit der Remotesitzung s-1:',
    );
    for (const locale of ['en', 'de-DE', 'es-419', 'fr-FR', 'fr-CA', 'it-IT', 'pt-BR', 'tr-TR'] as const) {
      expect(renderPromptMessage('common', 'chrome.remoteReportDraft', locale, { sessionId: 's-1' })).toContain('s-1');
    }
    expect(catalogError(() => renderPromptMessage('common', 'chrome.remoteReportDraft', 'en', {})).code).toBe(
      'missing_param',
    );
  });

  it('renders fr-CA distinctly from fr-FR', () => {
    expect(renderPromptMessage('common', 'identity.generic', 'fr-CA')).toBe('Votre équipe TI');
    expect(renderPromptMessage('common', 'identity.generic', 'fr-FR')).toBe('Votre équipe informatique');
  });

  it('substitutePromptParams leaves {time:<ms>} and {remaining} for the renderer', () => {
    expect(substitutePromptParams('At {time:1767225600000} in {remaining} for {partner}', { partner: 'N' })).toBe(
      'At {time:1767225600000} in {remaining} for N',
    );
    expect(catalogError(() => substitutePromptParams('{time:1} {count}', {})).code).toBe('missing_param');
  });

  it('falls back to en for a locale outside the eight', () => {
    expect(renderPromptMessage('common', 'chrome.hide', 'xx' as PromptLocale)).toBe('Hide');
  });

  it('passes the renderer-owned placeholders through untouched', () => {
    expect(promptMessagePlaceholders('Restart in {remaining} at {time:1767225600000} for {partner}')).toEqual([
      'partner',
    ]);
  });
});

// W04 (#10190): the notice.info copy the agent renders (agent/internal/promptkinds).
describe('notice namespace', () => {
  const NOTICE_KEYS = [
    'action.ok',
    'action.openSettings',
    'safeMode.title',
    'safeMode.body',
    'safeMode.bodyNow',
    'sessionEnded.title',
    'sessionEnded.body',
    'sessionEnded.bodyNoTechnician',
    'sessionEnded.durationLabel',
    'sessionEnded.durationMinutes',
    'sessionEnded.durationUnderMinute',
    'tcc.title',
    'tcc.body',
    'tcc.permission.fullDiskAccess',
    'tcc.permission.screenRecording',
    'tcc.permission.accessibility',
  ];

  it('is registered and carries exactly the keys the agent renders', () => {
    expect(Object.keys(PROMPT_CATALOG)).toContain('notice');
    const ns = (PROMPT_CATALOG as Record<string, { messages: Record<string, unknown> }>).notice;
    expect(Object.keys(ns?.messages ?? {}).sort()).toEqual([...NOTICE_KEYS].sort());
  });

  it('leaves the safe-mode time to the renderer', () => {
    expect(renderPromptMessage('notice', 'safeMode.body', 'en', { at: '{time:1767225600000}' })).toContain(
      '{time:1767225600000}',
    );
  });

  it('renders in the session locale', () => {
    expect(renderPromptMessage('notice', 'action.ok', 'tr-TR')).toBe('Tamam');
    expect(renderPromptMessage('notice', 'action.openSettings', 'de-DE')).toBe('Einstellungen öffnen');
    expect(renderPromptMessage('notice', 'sessionEnded.body', 'fr-CA', { technician: 'Dana' })).toContain('Dana');
  });

  it('needs the technician parameter', () => {
    expect(() => renderPromptMessage('notice', 'sessionEnded.body', 'en', {})).toThrow(/needs parameter "technician"/);
  });
});

// W06 (#10190): the remote.consent and remote.session copy the agent renders
// (agent/internal/promptkinds/remote.go).
// One name for the same people when the provider's name is not known (#14905).
describe('the generic name of the provider', () => {
  const NAME: Record<PromptLocale, RegExp> = {
    en: /\b[Yy]our IT team\b/,
    'de-DE': /\bIhr(em)? IT-Team\b/,
    'es-419': /\b[Ss]u equipo de TI\b/,
    'fr-FR': /\b[Vv]otre équipe informatique\b/,
    'fr-CA': /\b[Vv]otre équipe TI\b/,
    'it-IT': /\b([Ii]l|[Dd]el) tuo team IT\b/,
    'pt-BR': /\b[Ss]ua equipe de TI\b/,
    'tr-TR': /\bBT ekibiniz/,
  };
  const KEYS: Array<['common' | 'elevation', string]> = [
    ['common', 'identity.generic'],
    ['common', 'notify.requestReply.titleGeneric'],
    ['common', 'notify.requestStarted.title'],
    ['elevation', 'approved.bodyGeneric'],
    ['elevation', 'ask.bodyGeneric'],
    ['elevation', 'denied.bodyGeneric'],
    ['elevation', 'expired.bodyGeneric'],
    ['elevation', 'failed.bodyGeneric'],
    ['elevation', 'waiting.dismissUnprovenGeneric'],
    ['elevation', 'waiting.titleGeneric'],
  ];
  it.each(KEYS)('%s %s says "your IT team" in every language', (ns, key) => {
    for (const locale of PROMPT_LOCALES) {
      expect(renderPromptMessage(ns, key, locale, { program: 'setup.exe' }), locale).toMatch(NAME[locale]);
    }
  });
});

describe('remote namespace', () => {
  const REMOTE_KEYS = [
    'action.allow',
    'action.deny',
    'action.endSession',
    'action.keepSession',
    'action.reportProblem',
    'consent.title',
    'consent.body',
    'consent.bodyFrom',
    'consent.bodyOrganization',
    'consent.bodyGeneric',
    'consent.expiryProceed',
    'consent.expiryBlock',
    'fact.technician',
    'fact.email',
    'fact.organization',
    'fact.started',
    'session.title',
    'session.titleFrom',
    'session.titleOrganization',
    'session.titleGeneric',
    'session.body',
    'session.confirmEnd',
    'session.endFailed',
  ];

  it('is registered and carries exactly the keys the agent renders', () => {
    expect(Object.keys(PROMPT_CATALOG)).toContain('remote');
    const ns = (PROMPT_CATALOG as Record<string, { messages: Record<string, unknown> }>).remote;
    expect(Object.keys(ns?.messages ?? {}).sort()).toEqual([...REMOTE_KEYS].sort());
  });

  it('leaves the consent countdown to the renderer and states the policy consequence', () => {
    expect(renderPromptMessage('remote', 'consent.expiryProceed', 'en')).toBe('If no one answers, the session starts in {remaining}.');
    expect(renderPromptMessage('remote', 'consent.expiryBlock', 'en')).toBe('If no one answers, the session is declined in {remaining}.');
    for (const locale of PROMPT_LOCALES) {
      expect(renderPromptMessage('remote', 'consent.expiryProceed', locale)).toContain('{remaining}');
      expect(renderPromptMessage('remote', 'consent.expiryBlock', locale)).toContain('{remaining}');
    }
  });

  it('renders the decision labels in the session locale', () => {
    expect(renderPromptMessage('remote', 'action.deny', 'de-DE')).toBe('Ablehnen');
    expect(renderPromptMessage('remote', 'action.allow', 'fr-CA')).toBe('Autoriser');
    expect(renderPromptMessage('remote', 'session.titleFrom', 'pt-BR', { technician: 'Dana', organization: 'Northwind IT' })).toContain('Northwind IT');
  });

  // The person decides before the session starts, so the question says what
  // the technician will see and use (the agent's native dialog says the same:
  // "view and control this computer").
  const SEEN: Record<PromptLocale, RegExp[]> = {
    en: [/\bsee\b/, /screen/, /mouse/, /keyboard/],
    'de-DE': [/sehen/, /Bildschirm/, /Maus/, /Tastatur/],
    'es-419': [/\bver\b/, /pantalla/, /mouse/, /teclado/],
    'fr-FR': [/voir/, /écran/, /souris/, /clavier/],
    'fr-CA': [/voir/, /écran/, /souris/, /clavier/],
    'it-IT': [/vedere/, /schermo/, /mouse/, /tastiera/],
    'pt-BR': [/\bver\b/, /tela/, /mouse/, /teclado/],
    'tr-TR': [/gör/, /ekran/, /fare/, /klavye/],
  };

  it('asks in plain words: the consent question names the screen, mouse and keyboard', () => {
    const params = { technician: 'Dana', organization: 'Northwind IT' };
    expect(renderPromptMessage('remote', 'consent.body', 'en', params)).toBe(
      "Dana wants to see and control this computer's screen, mouse and keyboard.",
    );
    for (const locale of PROMPT_LOCALES) {
      for (const key of ['consent.body', 'consent.bodyFrom', 'consent.bodyOrganization', 'consent.bodyGeneric']) {
        const text = renderPromptMessage('remote', key, locale, params);
        for (const word of SEEN[locale]) expect(text, `${locale} ${key}`).toMatch(word);
      }
    }
  });

  it('says during the session that the technician can see the screen, collapsed (title) and open (body)', () => {
    const params = { technician: 'Dana', organization: 'Northwind IT' };
    expect(renderPromptMessage('remote', 'session.title', 'en', params)).toBe('Dana can see your screen');
    for (const locale of PROMPT_LOCALES) {
      const [see, screen] = SEEN[locale];
      for (const key of ['session.title', 'session.titleFrom', 'session.titleOrganization', 'session.titleGeneric']) {
        const text = renderPromptMessage('remote', key, locale, params);
        expect(text, `${locale} ${key}`).toMatch(screen!);
        expect(text, `${locale} ${key}`).toMatch(locale === 'de-DE' || locale === 'tr-TR' || locale === 'en' ? see! : /ver|voir|vedere/);
      }
      for (const word of SEEN[locale]) expect(renderPromptMessage('remote', 'session.body', locale), locale).toMatch(word);
    }
  });

  it('needs its parameters', () => {
    expect(() => renderPromptMessage('remote', 'session.titleFrom', 'en', { technician: 'Dana' })).toThrow(/needs parameter "organization"/);
  });
});
