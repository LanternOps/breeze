import type { NetworkInterfaceInfo } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { findTrustedProxyCidrMismatch, refuseOnTrustedProxyCidrFault, warnOnTrustedProxyCidrMismatch } from './proxyTrustBootCheck';

type Ifaces = NodeJS.Dict<NetworkInterfaceInfo[]>;

function v4(cidr: string, internal = false): NetworkInterfaceInfo {
  return { address: cidr.split('/')[0]!, netmask: '', family: 'IPv4', mac: '', internal, cidr } as NetworkInterfaceInfo;
}
function v6(cidr: string, internal = false): NetworkInterfaceInfo {
  return { address: cidr.split('/')[0]!, netmask: '', family: 'IPv6', mac: '', internal, cidr, scopeid: 0 } as NetworkInterfaceInfo;
}

const ifaces: Ifaces = {
  lo: [v4('127.0.0.1/8', true)],
  eth0: [v4('192.0.2.5/24'), v6('2001:db8::5/64')],
};

describe('findTrustedProxyCidrMismatch', () => {
  it('returns null when a /32 sits inside an attached subnet', () => {
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: '192.0.2.10/32', interfaces: ifaces })).toBeNull();
  });

  it('returns null when the configured CIDR is wider than an attached subnet', () => {
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: '192.0.0.0/16', interfaces: ifaces })).toBeNull();
  });

  it('is satisfied if any one entry overlaps', () => {
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: '198.51.100.7/32, 192.0.2.9', interfaces: ifaces })).toBeNull();
  });

  it('warns naming the configured CIDRs and detected subnets when nothing overlaps', () => {
    const msg = findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: '198.51.100.7/32', interfaces: ifaces });
    expect(msg).toContain('[proxy-trust]');
    expect(msg).toContain('198.51.100.7/32');
    expect(msg).toContain('192.0.2.0/24');
    expect(msg).toContain('2001:db8::/64');
    expect(msg).not.toContain('127.0.0.0/8');
    expect(msg).toContain('TRUSTED_PROXY_CIDRS');
  });

  it('does not match across address families', () => {
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: '2001:db9::1/128', interfaces: { eth0: [v4('192.0.2.5/24')] } })).not.toBeNull();
  });

  it('matches IPv6 containment', () => {
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: '2001:db8::10/128', interfaces: ifaces })).toBeNull();
  });

  it('stays silent when proxy headers are not trusted', () => {
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: false, trustedProxyCidrs: '198.51.100.7/32', interfaces: ifaces })).toBeNull();
  });

  it('stays silent for unset or empty CIDR lists', () => {
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: undefined, interfaces: ifaces })).toBeNull();
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: ' , ', interfaces: ifaces })).toBeNull();
  });

  it('stays silent when no non-loopback subnet is detected (cannot judge)', () => {
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: '198.51.100.7/32', interfaces: { lo: [v4('127.0.0.1/8', true)] } })).toBeNull();
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: '198.51.100.7/32', interfaces: {} })).toBeNull();
  });

  it('ignores malformed entries without throwing', () => {
    expect(() => findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: 'not-a-cidr,192.0.2.1/99,198.51.100.7/32', interfaces: ifaces })).not.toThrow();
    // Only malformed entries: nothing usable to compare, so no warning.
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: 'not-a-cidr,192.0.2.1/99', interfaces: ifaces })).toBeNull();
  });
});

describe('non-aligned subnets', () => {
  const docker: Ifaces = { eth0: [v4('172.17.9.5/20')] };
  const base = { trustProxyHeaders: true, trustedProxyCidrs: '198.51.100.7/32' };
  it('masks host bits in the warning text', () => {
    const msg = findTrustedProxyCidrMismatch({ ...base, interfaces: docker });
    expect(msg).toContain('172.17.0.0/20');
    expect(msg).not.toContain('172.17.9.5');
    expect(findTrustedProxyCidrMismatch({ ...base, interfaces: { eth0: [v4('192.0.2.77/25')] } })).toContain('192.0.2.0/25');
    expect(findTrustedProxyCidrMismatch({ ...base, interfaces: { eth0: [v6('2001:db8:0:5::5/60')] } })).toContain('2001:db8::/60');
  });
  it('overlaps inside a /20 and not just outside it', () => {
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: '172.17.15.9/32', interfaces: docker })).toBeNull();
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: '172.17.16.1/32', interfaces: docker })).not.toBeNull();
  });
  it('lists a shared subnet once and keeps malformed entries out of the message', () => {
    const msg = findTrustedProxyCidrMismatch({
      trustProxyHeaders: true,
      trustedProxyCidrs: 'not-a-cidr,198.51.100.7/32',
      interfaces: { eth0: [v4('192.0.2.5/24')], eth1: [v4('192.0.2.6/24')] },
    })!;
    expect(msg.match(/192\.0\.2\.0\/24/g)).toHaveLength(1);
    expect(msg).not.toContain('not-a-cidr');
  });
});

describe('loopback proxy', () => {
  it('does not warn when the proxy is on loopback', () => {
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: '127.0.0.1/32', interfaces: ifaces })).toBeNull();
    expect(findTrustedProxyCidrMismatch({ trustProxyHeaders: true, trustedProxyCidrs: '::1/128', interfaces: ifaces })).toBeNull();
  });
});

describe('warnOnTrustedProxyCidrMismatch', () => {
  it('treats unset TRUST_PROXY_HEADERS as auto: on outside production, off in production', () => {
    const warn = vi.fn();
    warnOnTrustedProxyCidrMismatch({ TRUSTED_PROXY_CIDRS: '198.51.100.7/32', NODE_ENV: 'development' }, { interfaces: ifaces, warn });
    expect(warn).toHaveBeenCalledTimes(1);
    warnOnTrustedProxyCidrMismatch({ TRUSTED_PROXY_CIDRS: '198.51.100.7/32', NODE_ENV: 'production' }, { interfaces: ifaces, warn });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('logs one warning and never throws', () => {
    const warn = vi.fn();
    warnOnTrustedProxyCidrMismatch({ TRUST_PROXY_HEADERS: 'true', TRUSTED_PROXY_CIDRS: '198.51.100.7/32' }, { interfaces: ifaces, warn });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('swallows interface enumeration failures', () => {
    const warn = vi.fn();
    expect(() => warnOnTrustedProxyCidrMismatch(
      { TRUST_PROXY_HEADERS: 'true', TRUSTED_PROXY_CIDRS: '198.51.100.7/32' },
      { interfaces: () => { throw new Error('boom'); }, warn },
    )).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('check skipped');
    expect(warn.mock.calls[0]![0]).toContain('boom');
  });

  it('accepts the boolean spellings validate.ts accepts', () => {
    const warn = vi.fn();
    warnOnTrustedProxyCidrMismatch({ TRUST_PROXY_HEADERS: '1', TRUSTED_PROXY_CIDRS: '198.51.100.7/32' }, { interfaces: ifaces, warn });
    warnOnTrustedProxyCidrMismatch({ TRUST_PROXY_HEADERS: 'no', TRUSTED_PROXY_CIDRS: '198.51.100.7/32' }, { interfaces: ifaces, warn });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

// #13656 W5b. With several API processes (BREEZE_API_SLOTS set) the proxy is on
// the compose network, so a pin that matches no attached subnet, or no pin at
// all, refuses to boot. Without slots the check above is unchanged.
describe('refuseOnTrustedProxyCidrFault', () => {
  const on = { TRUST_PROXY_HEADERS: 'true' };

  it('throws, naming the list and the attached subnets, when the pin overlaps none', () => {
    expect(() => refuseOnTrustedProxyCidrFault({ ...on, TRUSTED_PROXY_CIDRS: '198.51.100.7/32' }, { interfaces: ifaces }))
      .toThrow(/\[proxy-trust\].*198\.51\.100\.7\/32.*192\.0\.2\.0\/24/s);
  });

  it('says it is refusing to start, not that the warning may be ignored', () => {
    let message = '';
    try { refuseOnTrustedProxyCidrFault({ ...on, TRUSTED_PROXY_CIDRS: '198.51.100.7/32' }, { interfaces: ifaces }); } catch (err) { message = (err as Error).message; }
    expect(message).toContain('BREEZE_API_SLOTS');
    expect(message).toContain('refus');
    expect(message).not.toContain('Ignore this warning');
  });

  it('throws when headers are trusted and no pin is set, or only malformed ones', () => {
    for (const cidrs of [undefined, '', ' , ', 'not-a-cidr,192.0.2.1/99']) {
      expect(() => refuseOnTrustedProxyCidrFault({ ...on, TRUSTED_PROXY_CIDRS: cidrs }, { interfaces: ifaces }), String(cidrs))
        .toThrow(/TRUSTED_PROXY_CIDRS.*(missing|no usable)/i);
    }
  });

  it('counts unset TRUST_PROXY_HEADERS as on outside production, so a missing pin refuses there', () => {
    expect(() => refuseOnTrustedProxyCidrFault({ NODE_ENV: 'development' }, { interfaces: ifaces })).toThrow(/TRUSTED_PROXY_CIDRS/);
  });

  it('passes when a pin sits inside an attached subnet, is wider, or any one entry overlaps', () => {
    const warn = vi.fn();
    for (const cidrs of ['192.0.2.10/32', '192.0.0.0/16', '198.51.100.7/32, 192.0.2.9', '2001:db8::10/128']) {
      expect(() => refuseOnTrustedProxyCidrFault({ ...on, TRUSTED_PROXY_CIDRS: cidrs }, { interfaces: ifaces, warn }), cidrs).not.toThrow();
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('passes for a loopback proxy even when no non-loopback subnet is attached (host networking)', () => {
    expect(() => refuseOnTrustedProxyCidrFault({ ...on, TRUSTED_PROXY_CIDRS: '127.0.0.1/32' }, { interfaces: ifaces })).not.toThrow();
    expect(() => refuseOnTrustedProxyCidrFault({ ...on, TRUSTED_PROXY_CIDRS: '127.0.0.1/32' }, { interfaces: { lo: [v4('127.0.0.1/8', true)] } })).not.toThrow();
  });

  it('refuses when no non-loopback subnet is attached and the pin is not loopback: an unverified pin is not a passing one', () => {
    for (const interfaces of [{ lo: [v4('127.0.0.1/8', true)] }, {}]) {
      let message = '';
      try { refuseOnTrustedProxyCidrFault({ ...on, TRUSTED_PROXY_CIDRS: '198.51.100.7/32' }, { interfaces }); } catch (err) { message = (err as Error).message; }
      expect(message).toContain('[proxy-trust]');
      expect(message).toContain('no attached subnets');
    }
  });

  it('says plainly that a proxy on none of the API networks cannot run with slots, and the way out', () => {
    let message = '';
    try { refuseOnTrustedProxyCidrFault({ ...on, TRUSTED_PROXY_CIDRS: '198.51.100.7/32' }, { interfaces: ifaces }); } catch (err) { message = (err as Error).message; }
    expect(message).toContain('not on any network this API is attached to');
    expect(message).toContain('TRUST_PROXY_HEADERS=false');
  });

  it('the one-process warning is unchanged when no subnet is attached (cannot judge)', () => {
    const warn = vi.fn();
    warnOnTrustedProxyCidrMismatch({ TRUST_PROXY_HEADERS: 'true', TRUSTED_PROXY_CIDRS: '198.51.100.7/32' }, { interfaces: {}, warn });
    expect(warn).not.toHaveBeenCalled();
  });

  it('checks nothing when proxy headers are not trusted (nothing reads the pin)', () => {
    expect(() => refuseOnTrustedProxyCidrFault({ TRUST_PROXY_HEADERS: 'false', TRUSTED_PROXY_CIDRS: '198.51.100.7/32' }, { interfaces: ifaces })).not.toThrow();
    expect(() => refuseOnTrustedProxyCidrFault({ TRUST_PROXY_HEADERS: 'false' }, { interfaces: ifaces })).not.toThrow();
    expect(() => refuseOnTrustedProxyCidrFault({ NODE_ENV: 'production', TRUSTED_PROXY_CIDRS: '198.51.100.7/32' }, { interfaces: ifaces })).not.toThrow();
  });

  it('refuses when the attached subnets cannot be read: an unverified pin is not a passing one', () => {
    expect(() => refuseOnTrustedProxyCidrFault(
      { ...on, TRUSTED_PROXY_CIDRS: '192.0.2.10/32' },
      { interfaces: () => { throw new Error('boom'); } },
    )).toThrow(/boom/);
  });
});

describe('the one-process check stays advisory', () => {
  it('warns and does not throw for the same stale pin, and warns about nothing for a missing one', () => {
    const warn = vi.fn();
    expect(() => warnOnTrustedProxyCidrMismatch({ TRUST_PROXY_HEADERS: 'true', TRUSTED_PROXY_CIDRS: '198.51.100.7/32' }, { interfaces: ifaces, warn })).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(() => warnOnTrustedProxyCidrMismatch({ TRUST_PROXY_HEADERS: 'true' }, { interfaces: ifaces, warn })).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
