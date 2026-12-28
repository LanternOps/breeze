import { describe, expect, it } from 'vitest';
import {
  PATH_MODE_PASSED_DEVICE_RESPONSE_HEADERS,
  isDroppedDeviceResponseHeader, isNullBodyStatus, isPassedPathModeDeviceResponseHeader, parseDeviceSetCookie,
} from './tunnelDeviceResponse';

describe('isDroppedDeviceResponseHeader', () => {
  it('drops the headers the proxy decides and the ones that apply beyond one response, in any case', () => {
    for (const name of [
      'content-length', 'content-security-policy', 'content-security-policy-report-only', 'x-frame-options',
      'cache-control', 'referrer-policy', 'x-content-type-options', 'service-worker-allowed', 'alt-svc',
      'clear-site-data', 'report-to', 'reporting-endpoints', 'nel', 'strict-transport-security',
      'Access-Control-Allow-Origin', 'access-control-allow-credentials', 'Clear-Site-Data', 'NEL',
    ]) {
      expect(isDroppedDeviceResponseHeader(name), name).toBe(true);
    }
  });

  it('keeps the headers each route handles itself and ordinary per-response headers', () => {
    for (const name of ['content-type', 'location', 'set-cookie', 'etag', 'last-modified', 'content-disposition', 'content-encoding', 'vary']) {
      expect(isDroppedDeviceResponseHeader(name), name).toBe(false);
    }
  });
});

describe('isPassedPathModeDeviceResponseHeader', () => {
  it('passes the per-response headers a browser uses, in any case', () => {
    for (const name of [
      'content-type', 'content-encoding', 'content-language', 'content-disposition', 'content-range', 'accept-ranges',
      'etag', 'last-modified', 'expires', 'date', 'age', 'pragma', 'vary', 'retry-after', 'location', 'set-cookie',
      'x-content-type-options', 'Content-Type', 'ETag', 'X-Content-Type-Options',
    ]) {
      expect(isPassedPathModeDeviceResponseHeader(name), name).toBe(true);
    }
  });

  it('passes no other header: unknown names, x- names, hop-by-hop and the headers the route sets itself', () => {
    for (const name of [
      'x-device-model', 'x-anything', 'set-login', 'secure-session-registration', 'accept-ch', 'critical-ch',
      'origin-agent-cluster', 'www-authenticate', 'refresh', 'link', 'permissions-policy', 'timing-allow-origin',
      'cache-control', 'content-length', 'content-security-policy', 'referrer-policy', 'access-control-allow-origin',
      'x-breeze-tunnel-rewrite', 'clear-site-data', 'strict-transport-security', 'connection', 'keep-alive',
      'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host',
    ]) {
      expect(isPassedPathModeDeviceResponseHeader(name), name).toBe(false);
    }
  });
});

describe('the exact set of device response headers path mode passes', () => {
  it('is these 17 names and no other', () => {
    expect([...PATH_MODE_PASSED_DEVICE_RESPONSE_HEADERS].sort()).toEqual([
      'accept-ranges', 'age', 'content-disposition', 'content-encoding', 'content-language', 'content-range',
      'content-type', 'date', 'etag', 'expires', 'last-modified', 'location', 'pragma', 'retry-after',
      'set-cookie', 'vary', 'x-content-type-options',
    ]);
  });

  it('matches whole names only: a name that starts or ends with a listed name is not passed', () => {
    for (const listed of PATH_MODE_PASSED_DEVICE_RESPONSE_HEADERS) {
      for (const name of [`${listed}2`, `${listed}-x`, `${listed}x`, `x-${listed}`, `${listed} `, ` ${listed}`]) {
        expect(isPassedPathModeDeviceResponseHeader(name), name).toBe(false);
      }
      expect(isPassedPathModeDeviceResponseHeader(listed), listed).toBe(true);
    }
    for (const name of ['set-cookie2', 'content-type-x', 'etag-x', 'location-x', 'content-', 'x-', '']) {
      expect(isPassedPathModeDeviceResponseHeader(name), name).toBe(false);
    }
  });
});

describe('isNullBodyStatus', () => {
  it('is true for the statuses a response may not carry a body with, and only those', () => {
    for (const status of [204, 205, 304]) expect(isNullBodyStatus(status), String(status)).toBe(true);
    for (const status of [200, 201, 206, 301, 302, 303, 307, 400, 404, 500, 503]) {
      expect(isNullBodyStatus(status), String(status)).toBe(false);
    }
  });
});

describe('parseDeviceSetCookie', () => {
  it('splits a cookie into a trimmed name, value and attribute list with lowercase names', () => {
    expect(parseDeviceSetCookie(' SID = abc ; Path =/cgi; HttpOnly;; Max-Age=60 ')).toEqual({
      name: 'SID',
      value: 'abc',
      attributes: [
        { name: 'path', raw: 'Path =/cgi' },
        { name: 'httponly', raw: 'HttpOnly' },
        { name: 'max-age', raw: 'Max-Age=60' },
      ],
    });
  });

  it('keeps an Expires date with its comma and a quoted value', () => {
    expect(parseDeviceSetCookie('a="x y"; Expires=Wed, 21 Oct 2037 07:28:00 GMT')).toEqual({
      name: 'a',
      value: '"x y"',
      attributes: [{ name: 'expires', raw: 'Expires=Wed, 21 Oct 2037 07:28:00 GMT' }],
    });
  });

  it('keeps an empty value and everything after the first "=" in the value', () => {
    expect(parseDeviceSetCookie('a=')).toEqual({ name: 'a', value: '', attributes: [] });
    expect(parseDeviceSetCookie('a=b=c')).toEqual({ name: 'a', value: 'b=c', attributes: [] });
  });

  it('returns null for a cookie a browser would store with an empty name', () => {
    for (const v of ['', 'x', 'name-only; Path=/', '=x', ' =x', '\t=x', '=a=b; Path=/']) {
      expect(parseDeviceSetCookie(v)).toBeNull();
    }
  });

  it('returns null for a cookie holding a control character or a character outside Latin-1', () => {
    for (const v of ['a\u0000=1', 'a=1\u0000', 'a=1\r\nSet-Cookie: b=2', 'a=1; Path=/\n', 'a=1\u007f', 'a= ']) {
      expect(parseDeviceSetCookie(v)).toBeNull();
    }
    expect(parseDeviceSetCookie('a=1;\tHttpOnly')).not.toBeNull();
  });
});
