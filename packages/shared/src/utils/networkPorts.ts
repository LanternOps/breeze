// Service catalog for discovered open ports, and the one answer to "which web
// pages does this device have?" from what a network scan stored. The API (the
// device list's network rows) and the web console both read it from here, so a
// row and the device page can never offer different pages.

export type PortKind = 'web' | 'remote' | 'print' | 'file' | 'mgmt' | 'insecure' | 'other';

export type PortDescription = {
  label: string;
  kind: PortKind;
  risky: boolean;
};

type CatalogEntry = {
  label: string;
  kind: PortKind;
  // Only ports whose plaintext protocol carries credentials/data are marked
  // risky — this drives the "Unencrypted" warning badge, not just the
  // 'insecure' kind (kept separate in case a future entry needs one without
  // the other).
  risky?: boolean;
  // Ports that should default the proxy popover's scheme to HTTPS. Only web
  // ports need this; everything else defaults to plain HTTP.
  scheme?: 'https';
};

// Ports/services a network discovery scan commonly turns up. Extend this as
// new well-known services come up rather than special-casing them on the page.
const PORT_CATALOG: Record<number, CatalogEntry> = {
  21: { label: 'FTP', kind: 'insecure', risky: true },
  22: { label: 'SSH', kind: 'remote' },
  23: { label: 'Telnet', kind: 'insecure', risky: true },
  25: { label: 'SMTP', kind: 'other' },
  53: { label: 'DNS', kind: 'other' },
  80: { label: 'HTTP', kind: 'web' },
  88: { label: 'Kerberos', kind: 'other' },
  110: { label: 'POP3', kind: 'insecure', risky: true },
  135: { label: 'RPC', kind: 'mgmt' },
  137: { label: 'NetBIOS', kind: 'file' },
  138: { label: 'NetBIOS', kind: 'file' },
  139: { label: 'NetBIOS', kind: 'file' },
  143: { label: 'IMAP', kind: 'other' },
  161: { label: 'SNMP', kind: 'mgmt' },
  389: { label: 'LDAP', kind: 'mgmt' },
  443: { label: 'HTTPS', kind: 'web', scheme: 'https' },
  445: { label: 'SMB', kind: 'file' },
  515: { label: 'LPD', kind: 'print' },
  548: { label: 'AFP', kind: 'file' },
  631: { label: 'IPP', kind: 'print' },
  636: { label: 'LDAPS', kind: 'mgmt' },
  902: { label: 'ESXi', kind: 'mgmt' },
  1433: { label: 'MSSQL', kind: 'other' },
  1521: { label: 'Oracle', kind: 'other' },
  2049: { label: 'NFS', kind: 'file' },
  3306: { label: 'MySQL', kind: 'other' },
  3389: { label: 'RDP', kind: 'remote' },
  5900: { label: 'VNC', kind: 'remote' },
  5985: { label: 'WinRM', kind: 'mgmt' },
  5986: { label: 'WinRM (HTTPS)', kind: 'mgmt' },
  8006: { label: 'Proxmox', kind: 'web' },
  8080: { label: 'HTTP-alt', kind: 'web' },
  8443: { label: 'HTTPS-alt', kind: 'web', scheme: 'https' },
  9100: { label: 'Raw print (JetDirect)', kind: 'print' },
  9443: { label: 'HTTPS-alt', kind: 'web', scheme: 'https' },
  10000: { label: 'Webmin', kind: 'web' },
};

// When the port itself isn't in the catalog, fall back to the discovered
// service string (if the scan recorded one) to guess a kind.
function inferKindFromService(service: string): PortKind {
  if (/https?/i.test(service)) return 'web';
  if (/ssh|rdp|vnc/i.test(service)) return 'remote';
  if (/ipp|lpd|jetdirect/i.test(service)) return 'print';
  if (/smb|nfs|afp/i.test(service)) return 'file';
  if (/snmp|ldap|winrm/i.test(service)) return 'mgmt';
  return 'other';
}

export function describePort(port: number, service?: string): PortDescription {
  const known = PORT_CATALOG[port];
  if (known) {
    return { label: known.label, kind: known.kind, risky: !!known.risky };
  }
  if (service) {
    return { label: service, kind: inferKindFromService(service), risky: false };
  }
  return { label: String(port), kind: 'other', risky: false };
}

export function isWebPort(port: number, service?: string): boolean {
  return describePort(port, service).kind === 'web';
}

export function defaultSchemeForPort(port: number, service?: string): 'http' | 'https' {
  if (PORT_CATALOG[port]?.scheme === 'https') return 'https';
  if (service && /https/i.test(service)) return 'https';
  return 'http';
}

/** A web page of a network device that can be offered to a person. */
export type WebPage = {
  port: number;
  scheme: 'http' | 'https';
  /** What the scan found of the certificate; only on a confirmed https page. */
  tls?: 'trusted' | 'untrusted';
  /** A web server answered the scan. False: a web port is open and was not checked, so the scheme is a guess. */
  confirmed: boolean;
};

export type WebPages = {
  /** `unchecked`: the ports were not scanned. `none`: they were, and there is no page. */
  state: 'found' | 'none' | 'unchecked';
  pages: WebPage[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A `web` object of a scan answer as a page; null for a value that is not one. */
function confirmedPage(port: number, web: unknown): WebPage | null {
  if (!isRecord(web) || (web.scheme !== 'http' && web.scheme !== 'https')) return null;
  const tls = web.scheme === 'https' && (web.tls === 'trusted' || web.tls === 'untrusted') ? web.tls : undefined;
  return { port, scheme: web.scheme, ...(tls && { tls }), confirmed: true };
}

/**
 * The web pages in a stored `discovered_assets.open_ports` value, confirmed
 * pages first, then by port. An entry is `{ port, service }`, or a bare port
 * number from old scans, and may carry `web`: absent, the port was not checked
 * for a web server; null, none answered; an object, one did. The value is
 * untyped jsonb, so anything unknown is left out and never throws.
 */
export function findWebPages(openPorts: unknown): WebPages {
  if (!Array.isArray(openPorts)) return { state: 'unchecked', pages: [] };
  const checked = new Map<number, WebPage | null>();
  const guessed = new Map<number, WebPage>();
  for (const raw of openPorts as unknown[]) {
    const entry = typeof raw === 'number' ? { port: raw } : raw;
    if (!isRecord(entry)) continue;
    const { port, web } = entry;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    const service = typeof entry.service === 'string' ? entry.service : undefined;
    const page = confirmedPage(port, web);
    if (page) checked.set(port, page);
    else if (web === null) checked.set(port, checked.get(port) ?? null);
    else if (isWebPort(port, service)) {
      guessed.set(port, { port, scheme: defaultSchemeForPort(port, service), confirmed: false });
    }
  }
  const pages = [
    ...[...checked.values()].filter((page) => page !== null),
    ...[...guessed.values()].filter((page) => !checked.has(page.port)),
  ].sort((a, b) => Number(b.confirmed) - Number(a.confirmed) || a.port - b.port);
  return { state: pages.length > 0 ? 'found' : 'none', pages };
}
