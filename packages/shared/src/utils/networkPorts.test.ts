import { describe, expect, it } from 'vitest';
import { findWebPages } from './networkPorts';

const at = '2026-12-28T10:00:00Z';

describe('findWebPages', () => {
  it.each([null, undefined, 'junk', 7, {}, { port: 443 }])('%j says that the ports were not checked', (raw) => {
    expect(findWebPages(raw)).toEqual({ state: 'unchecked', pages: [] });
  });

  it.each([
    [[]],
    [[{ port: 22, service: 'ssh' }, { port: 9100, service: 'jetdirect' }]],
    [[{ port: 443, service: 'https', web: null }]],
  ])('%j has no page', (raw) => {
    expect(findWebPages(raw)).toEqual({ state: 'none', pages: [] });
  });

  it('takes the scheme and the certificate of a confirmed page from the scan, whatever the port', () => {
    expect(findWebPages([
      { port: 8080, service: 'http-alt', web: { scheme: 'https', tls: 'untrusted', checkedAt: at } },
      { port: 631, service: 'ipp', web: { scheme: 'http', checkedAt: at } },
      { port: 443, service: 'https', web: { scheme: 'https', tls: 'trusted', checkedAt: at } },
    ])).toEqual({
      state: 'found',
      pages: [
        { port: 443, scheme: 'https', tls: 'trusted', confirmed: true },
        { port: 631, scheme: 'http', confirmed: true },
        { port: 8080, scheme: 'https', tls: 'untrusted', confirmed: true },
      ],
    });
  });

  it('takes a web port that was not checked as a page that is not confirmed', () => {
    expect(findWebPages([{ port: 8443, service: '' }, { port: 80, service: 'http' }, { port: 22, service: 'ssh' }])).toEqual({
      state: 'found',
      pages: [{ port: 80, scheme: 'http', confirmed: false }, { port: 8443, scheme: 'https', confirmed: false }],
    });
  });

  it('puts confirmed pages first, then goes by port', () => {
    const { pages } = findWebPages([
      { port: 80, service: 'http' },
      { port: 9443, service: 'https', web: { scheme: 'https', tls: 'trusted', checkedAt: at } },
      { port: 443, service: 'https' },
      { port: 8080, service: 'http', web: { scheme: 'http', checkedAt: at } },
    ]);
    expect(pages.map((p) => [p.port, p.confirmed])).toEqual([[8080, true], [9443, true], [80, false], [443, false]]);
  });

  it('reads the bare port numbers of old scans', () => {
    expect(findWebPages([22, 443])).toEqual({ state: 'found', pages: [{ port: 443, scheme: 'https', confirmed: false }] });
  });

  it('leaves junk entries out', () => {
    expect(findWebPages([null, 'x', [], {}, { port: '80' }, { port: 0 }, { port: 70000 }, { port: 80.5 }, NaN, { port: 80, service: 5 }]))
      .toEqual({ state: 'found', pages: [{ port: 80, scheme: 'http', confirmed: false }] });
  });

  it.each(['yes', 1, {}, { scheme: 'ftp' }, undefined])('takes a web value of %j as not checked', (web) => {
    expect(findWebPages([{ port: 443, web }]).pages).toEqual([{ port: 443, scheme: 'https', confirmed: false }]);
    expect(findWebPages([{ port: 22, web }]).state).toBe('none');
  });

  it('gives tls only with https and only for a known value', () => {
    expect(findWebPages([
      { port: 80, web: { scheme: 'http', tls: 'untrusted' } },
      { port: 443, web: { scheme: 'https', tls: 'odd' } },
    ]).pages).toEqual([{ port: 80, scheme: 'http', confirmed: true }, { port: 443, scheme: 'https', confirmed: true }]);
  });

  it('takes https without a certificate verdict as confirmed, and gives no verdict', () => {
    const { pages } = findWebPages([{ port: 443, service: 'https', web: { scheme: 'https', checkedAt: at } }]);
    expect(pages).toEqual([{ port: 443, scheme: 'https', confirmed: true }]);
    expect(pages[0]).not.toHaveProperty('tls');
  });

  it('keeps a web port that could not be asked, also when the same scan checked others', () => {
    expect(findWebPages([
      { port: 80, service: 'http', web: null },
      { port: 443, service: 'https' },
      { port: 8443, service: 'https', web: { scheme: 'https', checkedAt: at } },
    ])).toEqual({
      state: 'found',
      pages: [{ port: 8443, scheme: 'https', confirmed: true }, { port: 443, scheme: 'https', confirmed: false }],
    });
  });

  it('lists a port once, and what was checked wins over a guess', () => {
    expect(findWebPages([{ port: 443 }, { port: 443, web: { scheme: 'http', checkedAt: at } }, 443]).pages)
      .toEqual([{ port: 443, scheme: 'http', confirmed: true }]);
    expect(findWebPages([{ port: 443 }, { port: 443, web: null }]).state).toBe('none');
  });
});
