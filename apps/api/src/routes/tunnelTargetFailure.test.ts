import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { redactSecretsFromOutput } from '../services/secretRedaction';
import {
  TUNNEL_TARGET_CODES,
  classifyTunnelFailure,
  isMainPageRequest,
  isUntrustedCertificateFailure,
  isTunnelTargetCode,
  tunnelFailureCsp,
  tunnelFailurePage,
  tunnelFailureReply,
  tunnelFailureResponse,
  isEmbeddedFrameRequest,
  type TunnelFailureCode,
} from './tunnelTargetFailure';
import { CLOUDFLARE_SWALLOWED_STATUSES } from '../lib/cdnSwallowedStatuses';

const GET = 'Get "https://192.168.1.50:443/": ';

// Texts as net/http, net and crypto/tls write them. `Fetch` returns them as they are.
const GO_TEXTS: Array<[TunnelFailureCode, string]> = [
  // No answer to the connection.
  ['target_timeout', `${GET}context deadline exceeded`],
  ['target_timeout', `${GET}dial tcp 192.168.1.50:443: i/o timeout`],
  ['target_timeout', `${GET}dial tcp [fd00::5]:443: i/o timeout`],
  ['target_timeout', `${GET}dial tcp 192.168.1.50:443: connect: connection timed out`],
  ['target_timeout', `${GET}dial tcp 192.168.1.50:443: connect: operation timed out`],
  ['target_timeout', `${GET}dial tcp 192.168.1.50:443: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.`],
  // Both name Client.Timeout, but the connection was never made.
  ['target_timeout', `${GET}dial tcp 192.168.1.50:443: i/o timeout (Client.Timeout exceeded while awaiting headers)`],
  ['target_timeout', `${GET}net/http: request canceled while waiting for connection (Client.Timeout exceeded while awaiting headers)`],
  // Nothing listens.
  ['target_refused', `${GET}dial tcp 192.168.1.50:443: connect: connection refused`],
  ['target_refused', `${GET}dial tcp 192.168.1.50:443: connectex: No connection could be made because the target machine actively refused it.`],
  // No route.
  ['target_unreachable', `${GET}dial tcp 192.168.1.50:443: connect: no route to host`],
  ['target_unreachable', `${GET}dial tcp 192.168.1.50:443: connect: network is unreachable`],
  ['target_unreachable', `${GET}dial tcp 192.168.1.50:443: connect: host is down`],
  ['target_unreachable', `${GET}dial tcp 192.168.1.50:443: connectex: A socket operation was attempted to an unreachable host.`],
  ['target_unreachable', `${GET}dial tcp 192.168.1.50:443: connectex: A socket operation was attempted to an unreachable network.`],
  // Secure connection.
  ['target_tls_failed', `${GET}http: server gave HTTP response to HTTPS client`],
  ['target_tls_failed', `${GET}tls: first record does not look like a TLS handshake`],
  ['target_tls_failed', `${GET}remote error: tls: handshake failure`],
  ['target_tls_failed', `${GET}remote error: tls: protocol version not supported`],
  ['target_tls_failed', `${GET}tls: server selected unsupported protocol version 301`],
  ['target_tls_failed', `${GET}net/http: TLS handshake timeout`],
  // Something else than HTTP. The quoted part is the device's own text.
  ['target_not_http', `${GET}net/http: HTTP/1.x transport connection broken: malformed HTTP response "SSH-2.0-dropbear_2019.78"`],
  ['target_not_http', 'Get "http://192.168.1.50:443/": net/http: HTTP/1.x transport connection broken: malformed HTTP response "\\x15\\x03\\x01\\x00\\x02\\x02"'],
  ['target_not_http', `${GET}net/http: HTTP/1.x transport connection broken: malformed HTTP status code "banner"`],
  ['target_not_http', `${GET}net/http: HTTP/1.x transport connection broken: malformed HTTP version "HTTP/x"`],
  ['target_not_http', `${GET}net/http: HTTP/1.x transport connection broken: malformed MIME header line: hello`],
  ['target_not_http', `${GET}net/http: HTTP/1.x transport connection broken: malformed HTTP response "220 connection refused: EOF"`],
  // Connected, no complete answer.
  ['target_response_timeout', `${GET}net/http: timeout awaiting response headers`],
  ['target_response_timeout', `${GET}context deadline exceeded (Client.Timeout exceeded while awaiting headers)`],
  ['target_response_timeout', 'context deadline exceeded (Client.Timeout or context cancellation while reading body)'],
  // Fetch reads the body after client.Do, so this error has no `Get "…"` in front.
  ['target_response_timeout', 'context deadline exceeded'],
  ['target_response_timeout', `${GET}read tcp 192.168.1.9:51000->192.168.1.50:443: i/o timeout`],
  ['target_response_timeout', 'read tcp 192.168.1.9:51000->192.168.1.50:443: wsarecv: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.'],
  // Closed by the device.
  ['target_connection_closed', `${GET}EOF`],
  ['target_connection_closed', 'unexpected EOF'],
  ['target_connection_closed', `${GET}net/http: HTTP/1.x transport connection broken: unexpected EOF`],
  ['target_connection_closed', `${GET}http: server closed idle connection`],
  ['target_connection_closed', `${GET}read tcp 192.168.1.9:51000->192.168.1.50:443: read: connection reset by peer`],
  ['target_connection_closed', `${GET}read tcp 192.168.1.9:51000->192.168.1.50:443: wsarecv: An existing connection was forcibly closed by the remote host.`],
  ['target_connection_closed', 'Post "http://192.168.1.50/": write tcp 192.168.1.9:51000->192.168.1.50:80: write: broken pipe'],
  // About the agent, never about the device.
  ['agent_timeout', 'timeout waiting for agent command result'],
  ['agent_offline', 'agent offline'],
  ['agent_error', 'agent command result unavailable'],
  ['agent_error', 'agent_moved'],
  ['agent_error', 'tunnel_closed'],
  // The bridge computer's own name lookup, and its own refusals.
  ['agent_error', 'lookup printer.lan: i/o timeout'],
  ['agent_error', `${GET}dial tcp: lookup printer.lan on 192.168.1.1:53: read udp 192.168.1.9:5000->192.168.1.1:53: i/o timeout`],
  ['agent_error', `${GET}dial tcp: lookup printer.lan on 192.168.1.1:53: read udp 192.168.1.9:5000->192.168.1.1:53: read: connection refused`],
  // The bridge computer had no means to connect; the device was not asked.
  ['agent_error', `${GET}dial tcp 192.168.1.50:443: socket: too many open files`],
  ['agent_error', `${GET}dial tcp 192.168.1.50:443: connect: cannot assign requested address`],
  ['agent_error', `${GET}dial tcp 192.168.1.50:443: connectex: Only one usage of each socket address (protocol/network address/port) is normally permitted.`],
  ['agent_error', `${GET}dial tcp 192.168.1.50:443: connectex: An operation on a socket could not be performed because the system lacked sufficient buffer space or because a queue was full.`],
  ['agent_error', 'path must start with /'],
  ['agent_error', 'target_something_new'],
  ['agent_error', 'boom'],
  ['agent_error', ''],
];

describe('classifyTunnelFailure', () => {
  it.each([...TUNNEL_TARGET_CODES])('%s, as a newer agent sends it, is itself', (code) => {
    expect(classifyTunnelFailure(code)).toBe(code);
  });

  it.each(GO_TEXTS)('%s: %s', (code, text) => {
    expect(classifyTunnelFailure(text)).toBe(code);
  });

  it('does not read the requested address, which the person or the device page chose', () => {
    expect(classifyTunnelFailure('Get "http://192.168.1.50/?q=connection+refused%22:%20EOF": context deadline exceeded')).toBe('target_timeout');
    expect(classifyTunnelFailure('Get "http://192.168.1.50/tls: x \\" malformed HTTP response": boom')).toBe('agent_error');
  });

  it('reads the cause also after the secret redaction, which can take the closing quote of the address', () => {
    for (const [cause, code] of [
      ['context deadline exceeded', 'target_timeout'],
      ['dial tcp 192.168.1.50:80: i/o timeout', 'target_timeout'],
      ['EOF', 'target_connection_closed'],
    ] as const) {
      const text = redactSecretsFromOutput(`Get "http://192.168.1.50/p?token=abcdefghijkl": ${cause}`);
      expect(text).toContain('REDACTED');
      expect(classifyTunnelFailure(text), text).toBe(code);
    }
  });

  it('no text at all is an agent error', () => {
    expect(classifyTunnelFailure(undefined)).toBe('agent_error');
  });
});

describe('isUntrustedCertificateFailure', () => {
  it.each([
    ['tls_cert_untrusted', true],
    // What macOS says of a certificate it refuses for a reason Go has no error type for.
    [`${GET}tls: failed to verify certificate: x509: \u201c192.168.1.50\u201d certificate is not standards compliant`, true],
    [`${GET}tls: failed to parse certificate from server: x509: malformed certificate`, false],
    [`${GET}remote error: tls: handshake failure`, false],
    ['Get "http://192.168.1.50/": net/http: HTTP/1.x transport connection broken: malformed HTTP response "tls: failed to verify certificate: "', false],
    ['', false],
  ])('%s -> %s', (text, expected) => {
    expect(isUntrustedCertificateFailure(text)).toBe(expected);
  });
});

describe('tunnelFailureReply', () => {
  it('is a 504 for the two target timeouts and the agent timeout, a 502 for the rest', () => {
    const codes: TunnelFailureCode[] = [...TUNNEL_TARGET_CODES, 'agent_timeout', 'agent_offline', 'agent_error'];
    expect(codes.filter((code) => tunnelFailureReply(code).status === 504))
      .toEqual(['target_timeout', 'target_response_timeout', 'agent_timeout']);
    expect(codes.filter((code) => tunnelFailureReply(code).status === 502)).toHaveLength(codes.length - 3);
    // Each says something of its own.
    expect(new Set(codes.map((code) => tunnelFailureReply(code).message)).size).toBe(codes.length);
  });

  it('names both causes of a device that cannot be reached', () => {
    const { message } = tunnelFailureReply('target_unreachable');
    expect(message).toContain('switched off');
    expect(message).toContain('no route');
  });

  it('only the seven target codes are about the device', () => {
    expect(TUNNEL_TARGET_CODES).toHaveLength(7);
    for (const other of ['agent_timeout', 'agent_offline', 'agent_error', 'tls_cert_untrusted', 'agent_moved', 'session_expired', '', null, undefined]) {
      expect(isTunnelTargetCode(other)).toBe(false);
    }
  });
});

describe('isMainPageRequest', () => {
  it.each([
    ['GET', { 'sec-fetch-dest': 'document' }, true],
    ['GET', { 'sec-fetch-dest': 'iframe' }, true],
    ['GET', { 'sec-fetch-dest': 'frame' }, true],
    ['POST', { 'sec-fetch-dest': 'iframe' }, true],
    ['GET', { 'sec-fetch-dest': 'image', accept: 'text/html' }, false],
    ['GET', { 'sec-fetch-dest': 'script' }, false],
    ['GET', { 'sec-fetch-dest': 'empty', accept: 'text/html' }, false],
    // Without the header (plain http, older browsers) the Accept decides.
    ['GET', { accept: 'text/html,application/xhtml+xml;q=0.9' }, true],
    ['GET', { accept: '*/*' }, false],
    ['GET', {}, false],
    ['POST', { accept: 'text/html' }, false],
    ['HEAD', { accept: 'text/html' }, false],
  ] as Array<[string, Record<string, string>, boolean]>)('%s %j -> %s', (method, headers, expected) => {
    expect(isMainPageRequest(method, (name) => headers[name])).toBe(expected);
  });
});

describe('isEmbeddedFrameRequest', () => {
  it.each([
    ['GET', { 'sec-fetch-dest': 'iframe' }, true],
    ['GET', { 'sec-fetch-dest': 'frame' }, false],
    ['GET', { 'sec-fetch-dest': 'document' }, false],
    ['GET', { 'sec-fetch-dest': 'script', accept: 'text/html' }, false],
    ['GET', { accept: 'text/html,*/*' }, true],
    ['GET', { accept: '*/*' }, false],
  ] as Array<[string, Record<string, string>, boolean]>)('%s %j -> %s', (method, headers, expected) => {
    expect(isEmbeddedFrameRequest(method, (name) => headers[name])).toBe(expected);
  });
});

describe('tunnelFailureResponse', () => {
  const codes: TunnelFailureCode[] = [...TUNNEL_TARGET_CODES, 'agent_timeout', 'agent_offline', 'agent_error'];
  it.each(codes)('%s: a page goes out with a status whose body a CDN leaves alone; a part of a page keeps its own', async (code) => {
    const reply = tunnelFailureReply(code);
    const page = tunnelFailureResponse(reply, { mainPage: true, frameRules: "frame-ancestors 'self'" });
    expect(page.status).toBe(503);
    expect(CLOUDFLARE_SWALLOWED_STATUSES).not.toContain(page.status);
    expect(await page.text()).toContain(reply.message.split('.')[0]);
    expect(tunnelFailureResponse(reply, { mainPage: false, frameRules: '' }).status).toBe(reply.status);
  });

  it('is a 503 also for a failure that has another status', () => {
    const page = tunnelFailureResponse({ status: 409, message: 'moved' }, { mainPage: true, frameRules: '' });
    expect(page.status).toBe(503);
  });
});

describe('tunnelFailurePage', () => {
  it('is static, holds the message and escapes it', () => {
    const page = tunnelFailurePage('a <b> & "c" \'d\'');
    expect(page).toContain('a &lt;b&gt; &amp; &quot;c&quot; &#39;d&#39;');
    expect(page).not.toContain('<b>');
    expect(page).not.toMatch(/<script|<img|<link|<form|\son\w+=|https?:/i);
  });

  it('may load nothing, runs no script, and keeps the frame rules it is given', () => {
    const csp = tunnelFailureCsp("frame-ancestors 'self'");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp.endsWith("; frame-ancestors 'self'")).toBe(true);
    expect(csp).not.toMatch(/unsafe|script-src/);
    // The one style block is the one the policy names.
    const style = tunnelFailurePage('x').match(/<style>([\s\S]*?)<\/style>/)![1]!;
    expect(csp).toContain(`style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'`);
  });
});
