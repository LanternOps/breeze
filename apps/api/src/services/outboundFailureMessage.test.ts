import { describe, expect, it } from 'vitest';
import {
  OUTBOUND_FAILURE_REASONS,
  callerSafeOutboundError,
  outboundFailureMessage,
  storedOutboundFailureText,
} from './outboundFailureMessage';
import {
  ResponseDeadlineError,
  ResponseHeadersTimeoutError,
  ResponseTooLargeError,
} from './urlSafety';

const errno = (message: string, code: string) => Object.assign(new Error(message), { code });

describe('outboundFailureMessage', () => {
  it.each([
    [errno('connect ECONNREFUSED 203.0.113.9:443', 'ECONNREFUSED'), OUTBOUND_FAILURE_REASONS.refused],
    [errno('connect ENETUNREACH 2606:4700:4700::1111:443 - Local (:::0)', 'ENETUNREACH'), OUTBOUND_FAILURE_REASONS.unreachable],
    [errno('connect EHOSTUNREACH 203.0.113.9:443', 'EHOSTUNREACH'), OUTBOUND_FAILURE_REASONS.unreachable],
    [errno('read ECONNRESET', 'ECONNRESET'), OUTBOUND_FAILURE_REASONS.closed],
    [errno('socket hang up', 'ECONNRESET'), OUTBOUND_FAILURE_REASONS.closed],
    [errno('getaddrinfo ENOTFOUND idp.example.test', 'ENOTFOUND'), OUTBOUND_FAILURE_REASONS.nameResolution],
    [errno('connect ETIMEDOUT 203.0.113.9:443', 'ETIMEDOUT'), OUTBOUND_FAILURE_REASONS.timedOut],
    [errno('certificate has expired', 'CERT_HAS_EXPIRED'), OUTBOUND_FAILURE_REASONS.tlsExpired],
    [errno("Hostname/IP does not match certificate's altnames", 'ERR_TLS_CERT_ALTNAME_INVALID'), OUTBOUND_FAILURE_REASONS.tlsNameMismatch],
    [errno('self-signed certificate', 'DEPTH_ZERO_SELF_SIGNED_CERT'), OUTBOUND_FAILURE_REASONS.tlsUntrusted],
    [errno('unable to verify the first certificate', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'), OUTBOUND_FAILURE_REASONS.tlsUntrusted],
    [Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }), OUTBOUND_FAILURE_REASONS.timedOut],
    [new TypeError("Cannot read properties of null (reading 'setServername')"), OUTBOUND_FAILURE_REASONS.other],

    ['a thrown string 203.0.113.9', OUTBOUND_FAILURE_REASONS.other],
    [null, OUTBOUND_FAILURE_REASONS.other],
  ])('names the kind of failure only: %s', (err, expected) => {
    const text = outboundFailureMessage(err);
    expect(text).toBe(expected);
    expect(text).not.toMatch(/\d+\.\d+\.\d+\.\d+|::|:\d{2,5}\b/);
  });

  it("keeps safeFetch's own fixed-text errors", () => {
    for (const err of [
      new ResponseDeadlineError(30_000),
      new ResponseHeadersTimeoutError(10_000),
      new ResponseTooLargeError(1024),
      new Error('request timed out after 15000ms'),
      new Error('aborted'),
      new Error('connection closed before a response was received'),
      new Error('response closed before the body was complete'),
      new Error('upstream answered with an invalid HTTP status (99)'),
      new Error('upstream attempted a protocol upgrade, which is not supported'),
      new Error('upstream attempted a CONNECT tunnel (protocol upgrade), which is not supported'),
    ]) {
      expect(outboundFailureMessage(err)).toBe(err.message);
    }
  });

  it('classifies an errno-coded error by its code even when its text matches a fixed one', () => {
    expect(outboundFailureMessage(errno('aborted', 'ECONNRESET'))).toBe(OUTBOUND_FAILURE_REASONS.closed);
  });

  it('names the TLS problems an admin can act on', () => {
    expect(outboundFailureMessage(errno('certificate has expired', 'CERT_HAS_EXPIRED')))
      .toBe(OUTBOUND_FAILURE_REASONS.tlsExpired);
    expect(outboundFailureMessage(errno('Host: x. is not in the cert\'s altnames: DNS:a', 'ERR_TLS_CERT_ALTNAME_INVALID')))
      .toBe(OUTBOUND_FAILURE_REASONS.tlsNameMismatch);
    for (const code of ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']) {
      expect(outboundFailureMessage(errno('x', code))).toBe(OUTBOUND_FAILURE_REASONS.tlsUntrusted);
    }
    expect(outboundFailureMessage(errno('x', 'ERR_SSL_WRONG_VERSION_NUMBER'))).toBe(OUTBOUND_FAILURE_REASONS.tls);
  });
});

describe('callerSafeOutboundError', () => {
  it('returns a fixed-text error as it is', () => {
    const err = new ResponseDeadlineError(30_000);
    expect(callerSafeOutboundError(err)).toBe(err);
  });

  it("returns a plain Error with no code (this codebase's own check) as it is", () => {
    const err = new Error('safeFetch ran inside a held withDbAccessContext transaction (#1105)');
    expect(callerSafeOutboundError(err)).toBe(err);
  });

  it('wraps a library-internal TypeError, keeping the original as the cause', () => {
    const err = new TypeError("Cannot read properties of null (reading 'setServername')");
    const safe = callerSafeOutboundError(err);
    expect(safe.message).toBe(OUTBOUND_FAILURE_REASONS.other);
    expect(safe.cause).toBe(err);
  });

  it('wraps any other failure, keeping the original as the cause', () => {
    const err = errno('connect ECONNREFUSED 203.0.113.9:443', 'ECONNREFUSED');
    const safe = callerSafeOutboundError(err);
    expect(safe).not.toBe(err);
    expect(safe.message).toBe(OUTBOUND_FAILURE_REASONS.refused);
    expect(safe.cause).toBe(err);
  });
});

// #12853: rows written before #12851 hold the raw socket text, which can name
// the destination address, its port and the local socket. Text served from a
// stored record is reduced to the kind; everything else passes through.
describe('storedOutboundFailureText', () => {
  it.each([
    ['connect ECONNREFUSED 203.0.113.9:443', OUTBOUND_FAILURE_REASONS.refused],
    ['connect EADDRNOTAVAIL 10.1.2.3:443 - Local (10.0.0.5:0)', OUTBOUND_FAILURE_REASONS.unreachable],
    ['connect ENETUNREACH 2606:4700:4700::1111:443 - Local (:::0)', OUTBOUND_FAILURE_REASONS.unreachable],
    ['getaddrinfo ENOTFOUND hooks.example.test', OUTBOUND_FAILURE_REASONS.nameResolution],
    ['getaddrinfo EAI_AGAIN hooks.example.test', OUTBOUND_FAILURE_REASONS.nameResolution],
    ['read ECONNRESET', OUTBOUND_FAILURE_REASONS.closed],
    ['connect ETIMEDOUT 203.0.113.9:443', OUTBOUND_FAILURE_REASONS.timedOut],
    ['write EPIPE', OUTBOUND_FAILURE_REASONS.closed],
    ['connect EWHATEVER 203.0.113.9:443', OUTBOUND_FAILURE_REASONS.other],
  ])('reduces the legacy socket text %j to its kind', (stored, expected) => {
    expect(storedOutboundFailureText(stored)).toBe(expected);
  });

  it.each([
    'the connection was refused',
    'HTTP 503: Upstream is overloaded.',
    'HTTP 502: connect ECONNREFUSED 10.0.0.1:80',
    'Unsafe webhook URL: all resolved IPs for hooks.example.test are private/loopback/link-local',
    'Timeout after 30000ms',
    'request did not complete within 30000ms',
    'superseded_by_edit: webhook was edited or disabled after this delivery was queued',
    'Unknown error',
    '',
  ])('keeps %j as it is', (stored) => {
    expect(storedOutboundFailureText(stored)).toBe(stored);
  });

  it('passes null through', () => {
    expect(storedOutboundFailureText(null)).toBeNull();
  });
});
