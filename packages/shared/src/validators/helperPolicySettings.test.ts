import { describe, expect, it } from 'vitest';
import {
  ASSIST_FIRST_TABS,
  ASSIST_MAX_CUSTOM_LINKS,
  assistCustomLinkSchema,
  helperInlineSettingsSchema,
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
});
