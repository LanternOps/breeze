/**
 * Why a proxied request got no answer from the device (Network Proxy, both
 * modes). Pure leaf module: the codes, the reading of an agent's error text,
 * what each code says, and the small page a failed main page shows.
 *
 * The agent's own text holds addresses, so it is only ever read here: what is
 * sent, stored and logged is the code or its fixed message.
 */
import { createHash } from 'node:crypto';
import { CLOUDFLARE_SWALLOWED_STATUSES } from '../lib/cdnSwallowedStatuses';

/** What the device did. A newer agent sends these as the whole `error` text. */
export const TUNNEL_TARGET_CODES = [
  'target_timeout',
  'target_refused',
  'target_unreachable',
  'target_tls_failed',
  'target_not_http',
  'target_response_timeout',
  'target_connection_closed',
] as const;
export type TunnelTargetCode = (typeof TUNNEL_TARGET_CODES)[number];
/** The target codes, and the failures that are about the agent. */
export type TunnelFailureCode = TunnelTargetCode | 'agent_timeout' | 'agent_offline' | 'agent_error';

export function isTunnelTargetCode(value: unknown): value is TunnelTargetCode {
  return (TUNNEL_TARGET_CODES as readonly unknown[]).includes(value);
}

/** `sendCommandToAgentAwaitResult`'s own failures: nothing is known about the device. */
const AGENT_SIDE: Readonly<Record<string, TunnelFailureCode>> = {
  'timeout waiting for agent command result': 'agent_timeout',
  'agent offline': 'agent_offline',
};

/**
 * `Get "https://…": ` in front of an error of Go's http client. The address is
 * quoted with %q; the secret redaction of agent results (agentWs.ts) can take
 * its closing quote.
 */
const REQUEST_PREFIX = /^[A-Z][a-z]+ "(?:(?:[^"\\]|\\.)*"|\S*): /;
const causeOf = (errorText: string) => errorText.trim().replace(REQUEST_PREFIX, '');

/**
 * The certificate was refused. An agent says so with its own code; one that
 * does not know the reason behind it (macOS has some of its own) passes Go's
 * text on.
 */
export function isUntrustedCertificateFailure(errorText: string): boolean {
  return errorText === 'tls_cert_untrusted' || causeOf(errorText).startsWith('tls: failed to verify certificate: ');
}

/**
 * Go's error texts on Unix and Windows, for agents that do not send a code.
 * The first match decides, so the order is part of the rule.
 */
const GO_ERRORS: ReadonlyArray<readonly [RegExp, TunnelFailureCode]> = [
  // First: it quotes what the device sent, which may read like any line below.
  [/malformed (?:HTTP|MIME)/, 'target_not_http'],
  // The bridge computer could not look up a name; no device was asked.
  [/\blookup \S/, 'agent_error'],
  [/server gave HTTP response to HTTPS client|\btls: |TLS handshake/, 'target_tls_failed'],
  [/connection refused|actively refused/, 'target_refused'],
  [/no route to host|is unreachable|unreachable (?:host|network)|host is down/, 'target_unreachable'],
  // Before "Client.Timeout … awaiting headers", which Go also adds to a
  // connection that was never made.
  [/\bdial \w+ .*(?:i\/o timeout|timed out|did not properly respond)|while waiting for connection/, 'target_timeout'],
  [/Client\.Timeout|awaiting (?:response )?headers|while reading body/, 'target_response_timeout'],
  [/\bread \w+ .*(?:i\/o timeout|timed out|did not properly respond)/, 'target_response_timeout'],
  [/(?:^|: )(?:unexpected )?EOF$|connection reset|forcibly closed|server closed idle connection|broken pipe/, 'target_connection_closed'],
];

/**
 * What a failed `http_request` says. Text that is not known stays
 * `agent_error`: the device is blamed only for what the agent saw it do.
 */
export function classifyTunnelFailure(errorText: string | null | undefined): TunnelFailureCode {
  const text = (errorText ?? '').trim();
  if (isTunnelTargetCode(text)) return text;
  if (Object.hasOwn(AGENT_SIDE, text)) return AGENT_SIDE[text]!;
  const cause = causeOf(text);
  for (const [pattern, code] of GO_ERRORS) {
    if (pattern.test(cause)) return code;
  }
  // The agent's deadline covers the whole request. With the request in front it
  // ended before any answer began (Go does not say whether a connection was
  // made); on its own it ended while the body was read.
  if (cause === 'context deadline exceeded') return cause === text ? 'target_response_timeout' : 'target_timeout';
  return 'agent_error';
}

const REPLIES: Readonly<Record<TunnelFailureCode, { status: 502 | 504; message: string }>> = {
  target_timeout: { status: 504, message: 'The device did not answer in time.' },
  target_refused: { status: 502, message: 'The device refused the connection. Nothing is listening on this port.' },
  target_unreachable: { status: 502, message: 'The bridge computer cannot reach the device. The device may be switched off, or there is no route to it.' },
  target_tls_failed: { status: 502, message: 'The port answers, but a secure connection could not be set up.' },
  target_not_http: { status: 502, message: 'The port answers, but not with a web page.' },
  target_response_timeout: { status: 504, message: 'The device was reached, but did not send a complete answer in time.' },
  target_connection_closed: { status: 502, message: 'The device closed the connection before it answered.' },
  agent_timeout: { status: 504, message: 'The bridge agent did not answer in time.' },
  agent_offline: { status: 502, message: 'Bridge agent offline' },
  agent_error: { status: 502, message: 'Bridge agent error' },
};

export function tunnelFailureReply(code: TunnelFailureCode): { status: 502 | 504; message: string } {
  return REPLIES[code];
}

const MAIN_PAGE_DESTINATIONS: ReadonlySet<string> = new Set(['document', 'iframe', 'frame']);

/**
 * Whether a request opens a page, in a tab or a frame, and is not a part of
 * one. Browsers leave `Sec-Fetch-Dest` out on plain http.
 */
export function isMainPageRequest(method: string, header: (name: string) => string | undefined): boolean {
  const destination = header('sec-fetch-dest')?.trim().toLowerCase();
  if (destination) return MAIN_PAGE_DESTINATIONS.has(destination);
  return method.toUpperCase() === 'GET' && /\btext\/html\b/i.test(header('accept') ?? '');
}

/**
 * Whether a request opens a page in the frame that Breeze shows. A tab
 * (`document`) and a frame of a device's own frameset (`frame`) are not it.
 */
export function isEmbeddedFrameRequest(method: string, header: (name: string) => string | undefined): boolean {
  const destination = header('sec-fetch-dest')?.trim().toLowerCase();
  return destination ? destination === 'iframe' : isMainPageRequest(method, header);
}

/**
 * Status of every failure page. A CDN in front of the server puts its own page
 * in place of a 502 or 504 (lib/cdnSwallowedStatuses.ts), and the person has to
 * read this one.
 */
const FAILURE_PAGE_STATUS = 503;

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const PAGE_STYLE = 'body{margin:0;padding:3rem 1.5rem;font:16px/1.5 system-ui,sans-serif;color:#1f2937;background:#fff}'
  + 'main{max-width:32rem;margin:0 auto}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0}'
  + '@media(prefers-color-scheme:dark){body{color:#e5e7eb;background:#111827}}';
const PAGE_STYLE_HASH = createHash('sha256').update(PAGE_STYLE).digest('base64');

/** What a tab or frame shows when its page could not be fetched: our own words, never the device's. */
export function tunnelFailurePage(message: string): string {
  const text = message.replace(/[&<>"']/g, (char) => ESCAPES[char]!);
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width"><title>Network Proxy</title>'
    + `<style>${PAGE_STYLE}</style></head>`
    + `<body><main><h1>${text}</h1><p>Reload this page to try again, or open the device again from Breeze.</p></main></body></html>`;
}

/** The failure page loads nothing and runs nothing. `frameRules` is the mode's own policy, kept whole. */
export function tunnelFailureCsp(frameRules: string): string {
  return `default-src 'none'; style-src 'sha256-${PAGE_STYLE_HASH}'; base-uri 'none'; form-action 'none'; ${frameRules}`;
}

interface TunnelFailure {
  status: number;
  message: string;
  /** Headers of this failure's own. */
  headers?: Record<string, string>;
}

/** The answer to a failed request: the page for a main page, plain text for a part of one. */
export function tunnelFailureResponse(failure: TunnelFailure, opts: { mainPage: boolean; frameRules: string }): Response {
  if (!opts.mainPage) {
    return new Response(failure.message, {
      status: failure.status, headers: { ...failure.headers, 'content-type': 'text/plain; charset=UTF-8' },
    });
  }
  return new Response(tunnelFailurePage(failure.message), {
    status: FAILURE_PAGE_STATUS,
    headers: {
      ...failure.headers,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': tunnelFailureCsp(opts.frameRules),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

/** A refusal of the proxy itself. It is the failure page only where a page would lose its text on the way. */
export function tunnelRefusalResponse(refusal: TunnelFailure, opts: { mainPage: boolean; frameRules: string }): Response {
  const lost = (CLOUDFLARE_SWALLOWED_STATUSES as readonly number[]).includes(refusal.status);
  return tunnelFailureResponse(refusal, { ...opts, mainPage: opts.mainPage && lost });
}
