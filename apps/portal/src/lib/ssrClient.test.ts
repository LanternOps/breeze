import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { rememberSsrClientPeer, ssrClientHeaders } from './ssrClient';

describe('ssrClientHeaders', () => {
  it('relays the remembered peer and each client-address header present', () => {
    const request = new Request('https://portal.example/portal/dashboard', {
      headers: { 'x-forwarded-for': '203.0.113.7', 'x-real-ip': '203.0.113.7', 'cf-connecting-ip': '203.0.113.7' }
    });
    rememberSsrClientPeer(request, '172.30.0.11');
    expect(ssrClientHeaders(request)).toEqual({
      'x-breeze-ssr-peer': '172.30.0.11',
      'x-breeze-ssr-x-forwarded-for': '203.0.113.7',
      'x-breeze-ssr-x-real-ip': '203.0.113.7',
      'x-breeze-ssr-cf-connecting-ip': '203.0.113.7'
    });
  });

  it('drops an oversized relayed value and ignores an empty or oversized peer', () => {
    const request = new Request('https://portal.example/portal/dashboard', {
      headers: { 'x-forwarded-for': '1'.repeat(600) }
    });
    rememberSsrClientPeer(request, '172.30.0.11');
    expect(ssrClientHeaders(request)).toEqual({ 'x-breeze-ssr-peer': '172.30.0.11' });

    const empty = new Request('https://portal.example/portal/dashboard');
    rememberSsrClientPeer(empty, '   ');
    expect(ssrClientHeaders(empty)).toEqual({});

    const huge = new Request('https://portal.example/portal/dashboard');
    rememberSsrClientPeer(huge, 'x'.repeat(600));
    expect(ssrClientHeaders(huge)).toEqual({});
  });

  // Astro's context.clientAddress becomes the first X-Forwarded-For entry when
  // security.allowedDomains is configured. The relayed peer must stay the
  // socket address, so the portal config must not set it.
  it('portal Astro config does not set security.allowedDomains', () => {
    const configPath = fileURLToPath(new URL('../../astro.config.mjs', import.meta.url));
    expect(readFileSync(configPath, 'utf8')).not.toMatch(/allowedDomains/);
  });
});
