import { localDateInputValue } from './localDate';

// RFC 5987: filename*=<charset>'<lang>'<percent-encoded-value>. Lang is optional.
const FILENAME_STAR_PREFIX = /^[\w-]+'[^']*'/i;

export function filenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null;

  const parts = header.split(';').map((part) => part.trim());
  const filenameStar = parts.find((part) => part.toLowerCase().startsWith('filename*='));
  if (filenameStar) {
    const rawValue = filenameStar.slice(filenameStar.indexOf('=') + 1).trim();
    const value = unquote(rawValue).replace(FILENAME_STAR_PREFIX, '');
    try {
      return sanitizeFilename(decodeURIComponent(value));
    } catch (err) {
      if (!(err instanceof URIError)) throw err;
      return sanitizeFilename(value);
    }
  }

  const filename = parts.find((part) => part.toLowerCase().startsWith('filename='));
  if (filename) {
    return sanitizeFilename(unquote(filename.slice(filename.indexOf('=') + 1).trim()));
  }

  console.warn('Content-Disposition header has no filename param; using fallback', header);
  return null;
}

export function fallbackInstallerFilename(platform: 'windows' | 'macos'): string {
  return platform === 'windows' ? 'breeze-agent-windows.zip' : 'breeze-agent-macos.zip';
}

/** The longest name in front of a file name, in characters. */
const MAX_ORG_PART = 60;

/**
 * `acme-corp-devices-2027-01-02.csv`: a file with the data of one organization
 * starts with its name, as the file of the customer portal does. Letters of any
 * script stay; everything else becomes a hyphen, so no name can hold a path or a
 * character a file system refuses. Without an organization the name is `rest`.
 * A file of one device starts with the name of the device in the same way.
 */
export function orgFilename(orgName: string | null | undefined, rest: string): string {
  const words = (orgName ?? '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-/, '');
  const part = [...words].slice(0, MAX_ORG_PART).join('').replace(/-$/, '');
  return part ? `${part}-${rest}` : rest;
}

/**
 * The day in a file name, `2027-01-02`: the calendar day of the person, never the
 * UTC one. With a zone it is the day there, for a page that shows its times in it.
 */
export function fileDay(at: Date = new Date(), timeZone?: string): string {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
      const part = (type: string) => parts.find((p) => p.type === type)!.value;
      return `${part('year')}-${part('month')}-${part('day')}`;
    } catch {
      // Not a zone this browser knows: the browser's own day.
    }
  }
  return localDateInputValue(at);
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\"/g, '"');
  }
  return value;
}

function sanitizeFilename(value: string): string | null {
  const filename = value.trim().split(/[\\/]/).pop();
  return filename || null;
}
