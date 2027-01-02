import { describe, it, expect } from 'vitest';
import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { getRouteScope, isCatalogRecordRoute, isGlobalScopeRoute, isScopeInHeadingRoute, isSingleDocumentRoute, ROUTE_SCOPES } from './routeScope';

// #9035: pages whose own heading names the scope, so the layout's scope line
// would be a third confirmation of the same thing.
describe('isScopeInHeadingRoute', () => {
  it('matches the devices list (with or without a trailing slash)', () => {
    expect(isScopeInHeadingRoute('/devices')).toBe(true);
    expect(isScopeInHeadingRoute('/devices/')).toBe(true);
  });
  it('does not match device records or other fleet pages', () => {
    expect(isScopeInHeadingRoute('/devices/dev-1')).toBe(false);
    expect(isScopeInHeadingRoute('/devices/groups')).toBe(false);
    expect(isScopeInHeadingRoute('/alerts')).toBe(false);
  });
  it('leaves the org-or-all classification untouched', () => {
    expect(getRouteScope('/devices')).toBe('org-or-all');
  });
});

describe('isSingleDocumentRoute', () => {
  it('matches quote and invoice DETAIL pages only', () => {
    expect(isSingleDocumentRoute('/billing/quotes/q-1')).toBe(true);
    expect(isSingleDocumentRoute('/billing/quotes/q-1/')).toBe(true);
    expect(isSingleDocumentRoute('/billing/invoices/abc-123')).toBe(true);
  });
  it('does NOT match the list pages — the fleet scope line is load-bearing there', () => {
    expect(isSingleDocumentRoute('/billing/quotes')).toBe(false);
    expect(isSingleDocumentRoute('/billing/invoices')).toBe(false);
    expect(isSingleDocumentRoute('/billing')).toBe(false);
  });
  it('does NOT match deeper sub-paths (a loosened [^/]+ would over-suppress)', () => {
    expect(isSingleDocumentRoute('/billing/quotes/q-1/edit')).toBe(false);
    expect(isSingleDocumentRoute('/billing/other/q-1')).toBe(false);
  });
  it('leaves the org-or-all classification untouched (orgId injection must not change)', () => {
    expect(getRouteScope('/billing/quotes/q-1')).toBe('org-or-all');
  });
});

describe('isCatalogRecordRoute', () => {
  it('matches the page of one script only, and leaves its classification (no orgId is injected)', () => {
    expect(isCatalogRecordRoute('/scripts/s-1')).toBe(true);
    expect(isCatalogRecordRoute('/scripts/new')).toBe(true);
    expect(isCatalogRecordRoute('/scripts')).toBe(false);
    expect(isCatalogRecordRoute('/scripts/')).toBe(false);
    expect(isCatalogRecordRoute('/scripts/s-1/executions')).toBe(false);
    expect(getRouteScope('/scripts/s-1')).toBe('catalog');
  });
});

describe('isGlobalScopeRoute', () => {
  it('treats the script library, new, and detail routes as global', () => {
    expect(isGlobalScopeRoute('/scripts')).toBe(true);
    expect(isGlobalScopeRoute('/scripts/')).toBe(true);
    expect(isGlobalScopeRoute('/scripts/new')).toBe(true);
    expect(isGlobalScopeRoute('/scripts/abc-123')).toBe(true);
  });
  it('treats patch surfaces as org-scoped so the switcher applies (single-org actions need an explicit orgId)', () => {
    expect(isGlobalScopeRoute('/patches')).toBe(false);
    expect(isGlobalScopeRoute('/patches/anything')).toBe(false);
  });
  it('treats alert templates as global', () => {
    expect(isGlobalScopeRoute('/alert-templates')).toBe(true);
  });
  it('classifies retired settings stubs through the general settings scope', () => {
    for (const path of ['/settings/alert-templates', '/settings/alert-templates/new', '/settings/alert-templates/abc-123']) {
      expect(getRouteScope(path)).toBe(getRouteScope('/settings/unused-redirect'));
    }
    expect(ROUTE_SCOPES.some((entry) => entry.pattern.source.includes('settings\\/alert-templates'))).toBe(false);
  });
  it('treats script execution history as org-scoped (exception)', () => {
    // Execution history lives at /scripts/:id/executions (not /scripts/executions)
    expect(isGlobalScopeRoute('/scripts/abc-123/executions')).toBe(false);
  });
  it('treats device/state routes as scoped', () => {
    expect(isGlobalScopeRoute('/')).toBe(false);
    expect(isGlobalScopeRoute('/devices')).toBe(false);
    expect(isGlobalScopeRoute('/alerts')).toBe(false);
  });
});

describe('getRouteScope', () => {
  it('classifies the load-bearing kinds', () => {
    expect(getRouteScope('/')).toBe('org-or-all');
    expect(getRouteScope('/devices')).toBe('org-or-all');
    expect(getRouteScope('/patches')).toBe('org-or-all');
    expect(getRouteScope('/scripts/abc/executions')).toBe('org-or-all');
    expect(getRouteScope('/scripts')).toBe('catalog');
    expect(getRouteScope('/backup')).toBe('org-required');
    expect(getRouteScope('/settings/organizations')).toBe('partner-settings');
    // The organization is in the address: the line that asks to choose one would contradict the page.
    expect(getRouteScope('/settings/organizations/abc-123')).toBe('org-record');
    // #9794: the Sites list and a site's detail work fleet-wide or in one org,
    // not as MSP-level settings (which would hide the fleet scope line).
    expect(getRouteScope('/sites')).toBe('org-or-all');
    expect(getRouteScope('/sites/abc')).toBe('org-or-all');
    expect(getRouteScope('/sites/abc/')).toBe('org-or-all');
    expect(getRouteScope('/settings/users')).toBe('partner-settings');
    expect(getRouteScope('/integrations')).toBe('partner-settings');
    expect(getRouteScope('/remote')).toBe('org-or-all');
    expect(getRouteScope('/remote/quick-support')).toBe('device');
    expect(getRouteScope('/remote/terminal/dev-1')).toBe('device');
    expect(getRouteScope('/settings/profile')).toBe('self');
    expect(getRouteScope('/approvals')).toBe('self');
    expect(getRouteScope('/admin/quarantined')).toBe('platform');
    expect(getRouteScope('/login')).toBe('auth');
  });

  it('the AI tasks work with all orgs selected; the Library tab asks for one itself', () => {
    expect(getRouteScope('/operator')).toBe('org-or-all');
    expect(getRouteScope('/operator/')).toBe('org-or-all');
  });

  it('Discovery works with all orgs selected; its other tabs ask for one themselves (#15691)', () => {
    expect(getRouteScope('/discovery')).toBe('org-or-all');
    expect(getRouteScope('/discovery/')).toBe('org-or-all');
  });

  it('Monitoring and the printers page work with all orgs selected; Results asks for one itself (#15691)', () => {
    expect(getRouteScope('/monitoring/printers')).toBe('org-or-all');
    expect(getRouteScope('/monitoring')).toBe('org-or-all');
    expect(getRouteScope('/monitoring/')).toBe('org-or-all');
  });

  it('classifies the organization RECORD as its own kind (#5075) — it pins its org from the URL', () => {
    expect(getRouteScope('/organizations/abc123')).toBe('org-record');
    expect(getRouteScope('/organizations/abc123/')).toBe('org-record');
    expect(getRouteScope('/organizations/abc123/anything')).toBe('org-record');
  });

  it('classifies the organizations BOARD at the bare /organizations path as partner settings (the org picker itself works fleet-wide)', () => {
    expect(getRouteScope('/organizations')).toBe('partner-settings');
    expect(getRouteScope('/organizations/')).toBe('partner-settings');
  });

  it('does NOT suppress orgId injection on the record — the page passes orgIdOverride per request', () => {
    // isGlobalScopeRoute is the injection chokepoint. Marking the record global
    // would strip ?orgId= from every ambient caller mounted inside it, silently
    // widening those reads to "all accessible orgs" instead of pinning one.
    expect(isGlobalScopeRoute('/organizations/abc123')).toBe(false);
  });

  it('classifies /flows (Tool Catalog W3) as org-or-all', () => {
    expect(getRouteScope('/flows')).toBe('org-or-all');
    expect(getRouteScope('/flows/9f1c0f4e-0000-4000-8000-000000000000')).toBe('org-or-all');
    expect(getRouteScope('/flows/runs/9f1c0f4e-0000-4000-8000-000000000000')).toBe('org-or-all');
  });

  it('classifies the Wisp thread page (W06 #9918) as partner-settings — its subject is the grant, not the switcher', () => {
    expect(getRouteScope('/ai/wisp/thread/9f1c0f4e-0000-4000-8000-000000000000')).toBe('partner-settings');
    expect(getRouteScope('/ai/wisp/thread')).toBeNull();
    // Not catalog: the page opts out of ambient orgId per request instead.
    expect(isGlobalScopeRoute('/ai/wisp/thread/abc')).toBe(false);
  });

  it('classifies the Wisp home (W08 #9921) as partner-settings like the thread page, and the Breeze AI chat (/ai/chat) as org-or-all', () => {
    expect(getRouteScope('/wisp')).toBe('partner-settings');
    expect(isGlobalScopeRoute('/wisp')).toBe(false);
    expect(getRouteScope('/ai/chat')).toBe('org-or-all');
    // /wisp/chat and /workspace only redirect to /ai/chat now; keep classifying the redirect hop.
    expect(getRouteScope('/wisp/chat')).toBe('org-or-all');
    expect(getRouteScope('/workspace')).toBe('org-or-all');
  });

  it('returns null for routes outside the registry', () => {
    expect(getRouteScope('/definitely-not-a-page')).toBeNull();
  });
});

// Contract: every real page in src/pages must classify to a kind. A new page
// that is not registered here fails this test — declare its scope in
// routeScope.ts (see the kind definitions there) instead of letting the page
// invent its own relationship with the org switcher.
describe('routeScope contract — every page is registered', () => {
  const pagesDir = join(__dirname, '..', 'pages');

  function collectAstroFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectAstroFiles(full));
      else if (entry.isFile() && entry.name.endsWith('.astro')) out.push(full);
    }
    return out;
  }

  // src/pages/devices/[id].astro -> /devices/abc123 ; index.astro -> parent path
  function fileToRoute(file: string): string {
    let route = relative(pagesDir, file).split(sep).join('/');
    route = route.replace(/\.astro$/, '');
    route = route.replace(/(^|\/)index$/, '');
    route = route.replace(/\[[^\]]+\]/g, 'abc123');
    return `/${route}`.replace(/\/+$/, '') || '/';
  }

  const routes = collectAstroFiles(pagesDir).map((f) => ({ file: relative(pagesDir, f), route: fileToRoute(f) }));

  it('found the pages directory (sanity)', () => {
    expect(routes.length).toBeGreaterThan(50);
  });

  it.each(routes)('$file ($route) has a declared scope', ({ route }) => {
    expect(getRouteScope(route)).not.toBeNull();
  });

  // Reachability / shadowing check: every ROUTE_SCOPES entry must be the FIRST
  // match for at least one real page — otherwise it is dead (matches nothing) or
  // shadowed (a broader prefix placed before it always wins), which is exactly
  // what a mis-ordered narrow exception looks like. Patterns that intentionally
  // cover routes with no static .astro page (client-routed, redirect stubs,
  // synthetic error pages) are allowlisted below with a reason.
  const PAGELESS_PATTERN_ALLOWLIST: Array<{ source: string; reason: string }> = [
    { source: /^\/account\/inactive$/.source, reason: 'suspended-account interstitial, not a static page' },
    { source: /^\/remote(\/.*)?$/.source, reason: 'remote surfaces are client-routed from device detail' },
    { source: /^\/(login|register|register-partner|forgot-password|reset-password|accept-invite|setup|auth|404|500)(\/.*)?$/.source, reason: 'auth flows + synthetic 404/500 error pages' },
    { source: /^\/oauth(\/.*)?$/.source, reason: 'OAuth callback routes are API-handled, not pages' },
    { source: /^\/alert-templates(\/.*)?$/.source, reason: 'legacy top-level catalog route (moved under /settings/alert-templates, #1425); kept for classifier back-compat — see the isGlobalScopeRoute test above' },
  ];
  const allowed = new Set(PAGELESS_PATTERN_ALLOWLIST.map((a) => a.source));

  it('every registry pattern is reachable (no dead or shadowed entries)', () => {
    const reached = new Set<number>();
    for (const { route } of routes) {
      const idx = ROUTE_SCOPES.findIndex(({ pattern }) => pattern.test(route.replace(/\/+$/, '') || '/'));
      if (idx >= 0) reached.add(idx);
    }
    const unreachable = ROUTE_SCOPES
      .map(({ pattern }, i) => ({ source: pattern.source, i }))
      .filter(({ source, i }) => !reached.has(i) && !allowed.has(source))
      .map(({ source }) => source);
    expect(unreachable).toEqual([]);
  });
});
