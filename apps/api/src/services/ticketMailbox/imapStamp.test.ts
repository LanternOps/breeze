import { afterEach, describe, expect, it, vi } from 'vitest';
import { operatorStamp, operatorStampConsulted, trustedAuthservIds } from './imapStamp';

const ENV = 'TICKET_MAILBOX_IMAP_AUTHSERV_IDS';

const TOP = 'mx.example.org; spf=pass smtp.mailfrom=example.com; dkim=pass header.d=example.com; dmarc=pass header.from=example.com';
const RELAY = 'relay.example.org; spf=pass smtp.mailfrom=example.com; dmarc=pass header.from=example.com';
const SECOND_CONFIGURED = 'mx.example.org; dmarc=pass header.from=other.org';
const QUOTED_ARC = 'mail.swartzit.com; dkim=pass header.d=gmail.com header.s=20260707 header.b=fQr1NHo5; dmarc=pass (policy=none) header.from=gmail.com; arc=pass ("google.com:s=arc-20260327:i=1"); spf=softfail (mail.swartzit.com: 192.168.86.211 is neither permitted nor denied by domain of sender@gmail.com) smtp.mailfrom=sender@gmail.com';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('trustedAuthservIds', () => {
  it('splits, trims, lower-cases, and dedupes', () => {
    vi.stubEnv(ENV, ' MX.Example.org , mail.example.org ,, mx.example.org ');
    expect(trustedAuthservIds()).toEqual(['mx.example.org', 'mail.example.org']);
  });

  it('is empty when unset', () => {
    expect(trustedAuthservIds()).toEqual([]);
  });
});

describe('operatorStamp', () => {
  it('stamps the topmost line when its authserv-id is configured', () => {
    vi.stubEnv(ENV, 'mx.example.org');
    expect(operatorStamp([TOP])).toEqual({ kind: 'stamp', authservId: 'mx.example.org', value: TOP });
  });

  it('fails closed when nothing is configured, even with a stamp present', () => {
    expect(operatorStamp([TOP])).toEqual({ kind: 'no-config' });
  });

  it('is no-stamp when there is no Authentication-Results header at all', () => {
    vi.stubEnv(ENV, 'mx.example.org');
    expect(operatorStamp([])).toEqual({ kind: 'no-stamp' });
  });

  it('ignores an untrusted topmost even when a configured line sits below it', () => {
    vi.stubEnv(ENV, 'mx.example.org');
    expect(operatorStamp([RELAY, TOP])).toEqual({ kind: 'untrusted' });
  });

  it('is ambiguous when a second line carries a configured authserv-id', () => {
    vi.stubEnv(ENV, 'mx.example.org');
    expect(operatorStamp([TOP, SECOND_CONFIGURED])).toEqual({ kind: 'ambiguous', count: 2 });
  });

  it('is unreadable when the topmost cannot be split', () => {
    vi.stubEnv(ENV, 'mx.example.org');
    expect(operatorStamp(['mx.example.org; dmarc=pass (unterminated'])).toEqual({ kind: 'unreadable' });
  });

  it('reads a real MTA stamp whose ARC comment holds a quoted seal', () => {
    vi.stubEnv(ENV, 'mail.swartzit.com');
    expect(operatorStamp([QUOTED_ARC])).toEqual({ kind: 'stamp', authservId: 'mail.swartzit.com', value: QUOTED_ARC });
  });

  it('is unreadable when a line below the trusted topmost cannot be split, as providerStamp does', () => {
    vi.stubEnv(ENV, 'mx.example.org');
    expect(operatorStamp([TOP, '(broken; dmarc=pass'])).toEqual({ kind: 'unreadable' });
  });

  it('matches the configured id case-insensitively', () => {
    vi.stubEnv(ENV, 'MX.Example.ORG');
    const result = operatorStamp(['MX.EXAMPLE.ORG; dmarc=pass header.from=example.com']);
    expect(result).toEqual({ kind: 'stamp', authservId: 'mx.example.org', value: 'MX.EXAMPLE.ORG; dmarc=pass header.from=example.com' });
  });
});

describe('operatorStampConsulted', () => {
  it('is undefined for a stamp', () => {
    expect(operatorStampConsulted({ kind: 'stamp', authservId: 'mx.example.org', value: TOP })).toBeUndefined();
  });

  it('names each miss', () => {
    expect(operatorStampConsulted({ kind: 'no-config' })).toBe('no operator MTA authserv-id configured');
    expect(operatorStampConsulted({ kind: 'no-stamp' })).toBe('no operator MTA stamp');
    expect(operatorStampConsulted({ kind: 'untrusted' })).toBe('Authentication-Results from an untrusted authserv-id ignored');
    expect(operatorStampConsulted({ kind: 'unreadable' })).toBe('Authentication-Results cannot be read');
    expect(operatorStampConsulted({ kind: 'ambiguous', count: 2 })).toBe(
      'operator MTA stamp ambiguous: 2 Authentication-Results headers carry a configured authserv-id',
    );
  });
});