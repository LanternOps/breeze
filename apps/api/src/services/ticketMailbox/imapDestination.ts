import type { LookupFunction } from 'node:net';
import { isHosted } from '../../config/env';
import { classifyNonRoutableHostname, isIpLiteralHost } from '../ipRanges';
import { createGuardedLookup, HostNotAllowedError } from '../urlSafety';

function normalizeHost(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, '');
}

function isAllowedHostname(host: string): boolean {
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const kind = classifyNonRoutableHostname(host);
  return host.length <= 253 && host.split('.').every((part) => label.test(part)) &&
    !isIpLiteralHost(host) && kind !== 'loopback' && kind !== 'metadata';
}

function allowedHosts(): string[] {
  if (isHosted()) return [];
  return (process.env.TICKET_MAILBOX_IMAP_ALLOWED_HOSTS ?? '')
    .split(',').map(normalizeHost).filter(isAllowedHostname);
}

export function isImapAvailable(): boolean {
  return allowedHosts().length > 0;
}

function isAllowlisted(host: string): boolean {
  return allowedHosts().includes(host);
}

export function getImapDestination(input: string) {
  const host = normalizeHost(input);
  if (!isAllowlisted(host)) throw new HostNotAllowedError(host);

  const guarded = createGuardedLookup({ allowPrivateNetwork: true });
  const lookup: LookupFunction = (hostname, options, callback) => {
    if (normalizeHost(hostname) !== host || !isAllowlisted(host)) {
      callback(new HostNotAllowedError(hostname), '', 0);
      return;
    }
    guarded(host, options, callback);
  };
  return { host, port: 993, servername: host, rejectUnauthorized: true, lookup } as const;
}
