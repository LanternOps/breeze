import { afterEach, describe, expect, it, vi } from 'vitest';
import { fallbackInstallerFilename, fileDay, filenameFromContentDisposition, orgFilename } from './downloadFilename';

describe('filenameFromContentDisposition', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads quoted filenames', () => {
    expect(filenameFromContentDisposition('attachment; filename="breeze-agent-windows.zip"')).toBe(
      'breeze-agent-windows.zip',
    );
  });

  it('prefers RFC 5987 filename star values', () => {
    expect(
      filenameFromContentDisposition(
        'attachment; filename="fallback.zip"; filename*=UTF-8\'\'breeze-agent%20windows.zip',
      ),
    ).toBe('breeze-agent windows.zip');
  });

  it('strips path separators from hostile filenames', () => {
    expect(filenameFromContentDisposition('attachment; filename="C:\\temp\\breeze-agent.msi"')).toBe(
      'breeze-agent.msi',
    );
  });

  it('handles RFC 5987 values with a language tag', () => {
    expect(
      filenameFromContentDisposition("attachment; filename*=UTF-8'en'breeze-agent.zip"),
    ).toBe('breeze-agent.zip');
  });

  it('strips path separators from filename* values', () => {
    expect(
      filenameFromContentDisposition("attachment; filename*=UTF-8''..%2Fevil.exe"),
    ).toBe('evil.exe');
  });

  it('falls back to the un-decoded value when percent-decoding fails', () => {
    expect(
      filenameFromContentDisposition("attachment; filename*=UTF-8''breeze%ZZ.zip"),
    ).toBe('breeze%ZZ.zip');
  });

  it('returns null for a null header without warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(filenameFromContentDisposition(null)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns null and warns when the header has no filename param', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(filenameFromContentDisposition('attachment')).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
  });

  it('returns null when sanitization yields an empty filename', () => {
    expect(filenameFromContentDisposition('attachment; filename="/"')).toBeNull();
  });
});

describe('fallbackInstallerFilename', () => {
  it('uses zip fallback for unsigned Windows bundles', () => {
    expect(fallbackInstallerFilename('windows')).toBe('breeze-agent-windows.zip');
  });

  it('uses macOS zip fallback', () => {
    expect(fallbackInstallerFilename('macos')).toBe('breeze-agent-macos.zip');
  });
});

describe('orgFilename', () => {
  const name = (org: string | null | undefined) => orgFilename(org, 'devices-2027-01-02.csv');

  it.each([
    ['Acme Corp', 'acme-corp'],
    ['  Müller & Söhne GmbH ', 'müller-söhne-gmbh'],
    ['../../etc: "a|b" <c>?*', 'etc-a-b-c'],
    ['株式会社アクメ', '株式会社アクメ'],
    ['=cmd', 'cmd'],
  ])('starts with the organization: %s', (org, part) => expect(name(org)).toBe(`${part}-devices-2027-01-02.csv`));

  it('keeps the name as it is without an organization, or with one that has no letter', () => {
    for (const org of [null, undefined, '', '***']) expect(name(org)).toBe('devices-2027-01-02.csv');
  });

  it('cuts a very long name, and ends it on a letter', () => {
    expect(name(`${'a'.repeat(59)} ${'b'.repeat(50)}`)).toBe(`${'a'.repeat(59)}-devices-2027-01-02.csv`);
  });
});

describe('fileDay', () => {
  // 03:30 UTC on Nov 5 is still Nov 4 in New York.
  const at = new Date('2026-11-05T03:30:00Z');

  it('is the calendar day in the zone it is given', () => {
    expect(fileDay(at, 'America/New_York')).toBe('2026-11-04');
    expect(fileDay(at, 'UTC')).toBe('2026-11-05');
  });

  it("is the day of the browser without a zone, or with one it does not know", () => {
    const local = new Date(2026, 10, 5, 23, 59);
    expect(fileDay(local)).toBe('2026-11-05');
    expect(fileDay(local, 'Pacific Standard Time')).toBe('2026-11-05');
  });
});
