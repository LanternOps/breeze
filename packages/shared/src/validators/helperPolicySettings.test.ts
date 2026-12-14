import { describe, expect, it } from 'vitest';
import {
  ASSIST_FIRST_TABS,
  ASSIST_MAX_CUSTOM_LINKS,
  assistCustomLinkSchema,
  helperInlineSettingsSchema,
  isAssistCustomLinkLabel,
  isAssistCustomLinkUrl,
} from './helperPolicySettings';

const link = (n: number) => ({ label: `Link ${n}`, url: `https://example.test/${n}` });

describe('helperInlineSettingsSchema', () => {
  it('defaults leave old inline settings valid', () => {
    const old = {
      enabled: true,
      showOpenPortal: true,
      showDeviceInfo: false,
      showRequestSupport: true,
      portalUrl: 'https://portal.example.test',
      lifecycleMode: 'on-demand',
      endpointMessaging: { enabled: false, allowUserReply: true },
      branding: { displayName: 'Example Assist' },
      showTrayIcon: false,
    };
    const parsed = helperInlineSettingsSchema.safeParse(old);
    expect(parsed.success).toBe(true);
    // Validation never writes defaults into a stored policy.
    expect(parsed.success && parsed.data).toEqual(old);
    expect(helperInlineSettingsSchema.safeParse({}).success).toBe(true);
  });

  it('accepts the four Assist fields', () => {
    const parsed = helperInlineSettingsSchema.safeParse({
      assistantEnabled: false,
      firstTab: 'requests',
      firstRunNotice: true,
      customLinks: [link(1), link(2)],
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects an http custom link', () => {
    expect(helperInlineSettingsSchema.safeParse({ customLinks: [{ label: 'Old', url: 'http://example.test' }] }).success).toBe(false);
    expect(assistCustomLinkSchema.safeParse({ label: 'X', url: 'javascript:alert(1)' }).success).toBe(false);
  });

  it('rejects a ninth custom link', () => {
    const eight = Array.from({ length: ASSIST_MAX_CUSTOM_LINKS }, (_, i) => link(i));
    expect(helperInlineSettingsSchema.safeParse({ customLinks: eight }).success).toBe(true);
    expect(helperInlineSettingsSchema.safeParse({ customLinks: [...eight, link(9)] }).success).toBe(false);
  });

  it('rejects a blank or 41-character link label', () => {
    expect(assistCustomLinkSchema.safeParse({ label: '  ', url: 'https://example.test' }).success).toBe(false);
    expect(assistCustomLinkSchema.safeParse({ label: 'x'.repeat(41), url: 'https://example.test' }).success).toBe(false);
    expect(assistCustomLinkSchema.safeParse({ label: 'x'.repeat(40), url: 'https://example.test' }).success).toBe(true);
  });

  it('accepts localized links up to the label and URL limits', () => {
    const link = { label: '😀'.repeat(40), url: 'https://example.test/' + 'é'.repeat(479) };
    expect(assistCustomLinkSchema.safeParse(link).success).toBe(true);
    expect(assistCustomLinkSchema.safeParse({ ...link, label: link.label + 'a' }).success).toBe(false);
    expect(assistCustomLinkSchema.safeParse({ ...link, url: link.url + 'a' }).success).toBe(false);
  });

  it("rejects firstTab 'files'", () => {
    expect(ASSIST_FIRST_TABS).toEqual(['home', 'assistant', 'requests', 'computer']);
    expect(helperInlineSettingsSchema.safeParse({ firstTab: 'files' }).success).toBe(false);
  });

  it('rejects non-boolean assistantEnabled and firstRunNotice', () => {
    expect(helperInlineSettingsSchema.safeParse({ assistantEnabled: 'false' }).success).toBe(false);
    expect(helperInlineSettingsSchema.safeParse({ firstRunNotice: 1 }).success).toBe(false);
  });
  it('refuses links with credentials, no host, or anything but https (same rule as Assist)', () => {
    for (const url of [
      'http://a.example',
      'file:///etc/passwd',
      'https://u:p@a.example',
      'https://x@a.example',
      'https://@a.example',
      'https://a.example@b.example/',
      'HTTPS://a.example',
      'https://',
      'https:///path',
      'https://a.example/ x',
      'https://a.example/\u0007',
      'https:\\\\a.example',
      'javascript:alert(1)',
    ]) {
      expect(isAssistCustomLinkUrl(url), url).toBe(false);
      expect(assistCustomLinkSchema.safeParse({ label: 'X', url }).success, url).toBe(false);
    }
    for (const url of ['https://status.example.com/x', 'https://a.example', 'https://a.example:8443/p?q=1#f']) {
      expect(isAssistCustomLinkUrl(url), url).toBe(true);
    }
  });

  it('refuses labels with control, bidi-override or zero-width characters', () => {
    for (const label of ['a\u0007b', 'a\nb', '\u202Egnp.exe', 'a\u2066b', 'a\u200Bb', 'a\u200Db', 'a\uFEFFb', 'a\u2028b']) {
      expect(isAssistCustomLinkLabel(label), JSON.stringify(label)).toBe(false);
      expect(assistCustomLinkSchema.safeParse({ label, url: 'https://a.example' }).success).toBe(false);
    }
    expect(isAssistCustomLinkLabel('Status page')).toBe(true);
  });

  it('refuses URL characters a browser would have to encode, and a stray %', () => {
    for (const url of [
      'https://a.example/x"&y',
      'https://a.example/<x>',
      'https://a.example/`x',
      'https://a.example/{x}',
      'https://a.example/x|y',
      'https://a.example/x^y',
      'https://a.example/100%',
      'https://a.example/%zz',
      'https://a.example/%4',
      'https://a.example\\x',
    ]) {
      expect(isAssistCustomLinkUrl(url), url).toBe(false);
      expect(assistCustomLinkSchema.safeParse({ label: 'X', url }).success, url).toBe(false);
    }
    expect(isAssistCustomLinkUrl('https://a.example/a%20b%2Fc')).toBe(true);
  });

  it('refuses a URL the WHATWG parser rejects', () => {
    for (const url of ['https://a.example:99999', 'https://[::1']) {
      expect(isAssistCustomLinkUrl(url), url).toBe(false);
    }
  });

  it('refuses a BOM, bidi or zero-width character anywhere in the URL', () => {
    for (const url of [
      'https://a.example/﻿x',
      'https://a.example/‮x',
      'https://a.example/x​y',
      'https://a.example/x‍y',
      'https://a.example/?q=⁦x',
      'https://a.example/#࢐',
    ]) {
      expect(isAssistCustomLinkUrl(url), JSON.stringify(url)).toBe(false);
    }
  });

  it('refuses every format (Cf) character in a label, including the rarer ones', () => {
    for (const cp of [0x0890, 0x0891, 0x110cd, 0x13430, 0x1bca0, 0xfeff, 0xe0001]) {
      expect(isAssistCustomLinkLabel(`a${String.fromCodePoint(cp)}b`), cp.toString(16)).toBe(false);
    }
  });
});
