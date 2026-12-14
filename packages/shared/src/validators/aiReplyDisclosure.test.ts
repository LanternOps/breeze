import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LOCALES } from '../utils/locale';
import {
  AI_REPLY_DISCLOSURE_DEFAULT_VERSION,
  AI_REPLY_DISCLOSURE_DEFAULTS,
  AI_REPLY_DISCLOSURE_LINE_MAX,
  AI_REPLY_DISCLOSURE_LINE_MIN,
  aiReplyDisclosureSettingsSchema,
  readAiReplyDisclosureSettings,
  resolveAiReplyDisclosure,
} from './aiReplyDisclosure';

/**
 * Bump AI_REPLY_DISCLOSURE_DEFAULT_VERSION when this changes: the version is
 * pinned on every offered reply intent, so editing a default wording without a
 * new version would make an approved intent's digest stop matching silently.
 */
const PINNED_DEFAULTS_HASH = '4fb60f530e6d89948fdb9cfe02c4a096938dafb54460cdfac2f9bf25d4a64b20';
const canonicalJson = (v: unknown): string =>
  JSON.stringify(v, (_k, val) => (val && typeof val === 'object' && !Array.isArray(val)
    ? Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
    : val));

describe('aiReplyDisclosureSettingsSchema (W07 #4176)', () => {
  it('rejects blank, short, URL, newline and template tokens', () => {
    for (const line of [
      '',
      'x',
      'see https://example.com for help today',
      'visit www.example.com for more help today',
      'two\nlines of disclosure text here',
      'Hi {{ticket_number}} from our support team',
    ]) {
      expect(aiReplyDisclosureSettingsSchema.safeParse({ line }).success).toBe(false);
    }
  });

  it('accepts a plain sentence within bounds, and null/absent (the default)', () => {
    expect(aiReplyDisclosureSettingsSchema.safeParse({ line: 'Thanks for writing in to the team!' }).success).toBe(true);
    expect(aiReplyDisclosureSettingsSchema.safeParse({ line: null }).success).toBe(true);
    expect(aiReplyDisclosureSettingsSchema.safeParse({}).success).toBe(true);
    expect(aiReplyDisclosureSettingsSchema.safeParse({ line: 'x'.repeat(AI_REPLY_DISCLOSURE_LINE_MAX + 1) }).success).toBe(false);
    expect(aiReplyDisclosureSettingsSchema.safeParse({ line: 'x'.repeat(AI_REPLY_DISCLOSURE_LINE_MIN) }).success).toBe(true);
  });

  it('the client never sends revision (strict)', () => {
    expect(aiReplyDisclosureSettingsSchema.safeParse({ line: null, revision: 3 }).success).toBe(false);
  });
});

describe('resolveAiReplyDisclosure (W07 #4176)', () => {
  it('always carries the locked prefix, whatever the partner wrote', () => {
    const d = resolveAiReplyDisclosure(
      { name: 'Acme IT', settings: { ticketing: { aiReplies: { line: 'Thanks for writing in to the team!', revision: 3 } } } },
      'en',
    );
    expect(d).toEqual({ disclosureLine: 'AI assistant · Thanks for writing in to the team!', disclosureVersion: '1003' });
  });

  it('default line names the partner and is version 1', () => {
    expect(resolveAiReplyDisclosure({ name: 'Acme IT', settings: {} }, 'en')).toEqual({
      disclosureLine: 'AI assistant · Acme IT uses an AI assistant to answer routine requests. Reply to this message to reach our team.',
      disclosureVersion: '1',
    });
  });

  it('a cleared line (null) falls back to the default wording and version', () => {
    const d = resolveAiReplyDisclosure({ name: 'Acme IT', settings: { ticketing: { aiReplies: { line: null, revision: 4 } } } }, 'en');
    expect(d.disclosureVersion).toBe(String(AI_REPLY_DISCLOSURE_DEFAULT_VERSION));
  });

  it('an invalid stored line is ignored, never shipped', () => {
    const d = resolveAiReplyDisclosure(
      { name: 'Acme IT', settings: { ticketing: { aiReplies: { line: 'see https://evil.example now please', revision: 2 } } } },
      'en',
    );
    expect(d.disclosureVersion).toBe('1');
    expect(d.disclosureLine).not.toContain('https://');
  });

  it('uses the locale prefix and default', () => {
    const d = resolveAiReplyDisclosure({ name: 'Acme IT', settings: {} }, 'de-DE');
    expect(d.disclosureLine.startsWith(`${AI_REPLY_DISCLOSURE_DEFAULTS['de-DE'].prefix} · `)).toBe(true);
    expect(d.disclosureLine).toContain('Acme IT');
  });

  it('a long partner name is cut so the line stays within 300 code points, on one line', () => {
    const d = resolveAiReplyDisclosure({ name: `Ä${'x'.repeat(500)}\nIT`, settings: {} }, 'en');
    expect(Array.from(d.disclosureLine).length).toBeLessThanOrEqual(300);
    expect(d.disclosureLine).not.toMatch(/[\r\n]/);
    expect(d.disclosureLine).toBe(d.disclosureLine.normalize('NFC').trim());
  });

  it('has a default for every supported locale, and the defaults hash is pinned', () => {
    expect(Object.keys(AI_REPLY_DISCLOSURE_DEFAULTS).sort()).toEqual([...SUPPORTED_LOCALES].sort());
    for (const { prefix, line } of Object.values(AI_REPLY_DISCLOSURE_DEFAULTS)) {
      expect(prefix.length).toBeGreaterThan(0);
      expect(line).toContain('{partner_name}');
    }
    expect(createHash('sha256').update(canonicalJson(AI_REPLY_DISCLOSURE_DEFAULTS)).digest('hex')).toBe(PINNED_DEFAULTS_HASH);
  });
});

describe('readAiReplyDisclosureSettings (W07 #4176)', () => {
  it('reads line and revision, tolerating junk', () => {
    expect(readAiReplyDisclosureSettings({ ticketing: { aiReplies: { line: 'Thanks for writing in to the team!', revision: 2 } } }))
      .toEqual({ line: 'Thanks for writing in to the team!', revision: 2 });
    expect(readAiReplyDisclosureSettings(null)).toEqual({ line: null, revision: 0 });
    expect(readAiReplyDisclosureSettings({ ticketing: { aiReplies: { line: 5, revision: 'x' } } })).toEqual({ line: null, revision: 0 });
  });
});
