import { defineMiddleware } from 'astro:middleware';
import { randomBytes } from 'node:crypto';
import { hasPortalSessionCookie, redirectToLoginAfter401 } from './lib/session';
import { rememberSsrClientPeer } from './lib/ssrClient';
import { isOutsideBase, stripBase, withBase } from './lib/basePath';
import { buildFallbackCspDirectives, resolvePortalCspHeader, withFrameAncestors } from './lib/csp';
import { prefixDevAssetUrls, shouldPrefixDevAssetUrls } from './lib/devAssetBase';
import { loadPortalBrandingWithStatus } from './lib/server';
import { resolveAuthenticatedLanding } from './lib/landing';
import { isProtectedPath, requiresAccountStatusGuard } from './lib/protectedPaths';
import { redirectToAccountDisabled } from './lib/accountStatus';

const authOnlyPaths = new Set(['/login', '/forgot-password', '/request-access']);

/** Build `/login?next=<path>` so an emailed deep link survives the auth wall. */
function loginWithNext(pathname: string, search: string): string {
  const target = `${pathname}${search}`;
  if (pathname === '/') return withBase('/login');
  return withBase(`/login?next=${encodeURIComponent(target)}`);
}

/** Where a signed-in customer belongs. A disabled account (sweep 2026-09-08
 *  G5-6) goes to its own page FIRST — /quotes is the one signed-in surface no
 *  visibility flag can turn off, so a disabled account bounced there used to
 *  403 all over again with no explanation. Otherwise, per their org's
 *  visibility flags: they come to read a proposal or pay a bill; `/dashboard`
 *  only leads when the org has explicitly turned it on (fail-closed, #4562). */
async function authenticatedLanding(request: Request): Promise<'/dashboard' | '/quotes' | '/account-disabled'> {
  const { branding, accountDisabled } = await loadPortalBrandingWithStatus(request);
  return resolveAuthenticatedLanding({ accountDisabled, branding });
}

function readClientAddress(context: { clientAddress?: string }): string | undefined {
  try {
    return context.clientAddress;
  } catch {
    return undefined;
  }
}

/** True for env flags set to `1`/`true`. Mirrors apps/web/src/middleware.ts. */
function readFlag(name: string): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/** Non-CSP security headers applied to every portal response. */
function applyBaseSecurityHeaders(headers: Headers): void {
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('X-Content-Type-Options', 'nosniff');
}

export const onRequest = defineMiddleware(async (context, next) => {
  // Defense-in-depth: the portal is mounted under BASE_PATH in prod — Caddy only
  // reverse-proxies `/portal` and `/portal/*` here (handle, not handle_path), so a
  // request outside the base never legitimately reaches us (web owns the root).
  // Astro's node server is base-optional in routing and would otherwise serve pages
  // at un-based paths (e.g. /login → the portal login page); return 404 instead so
  // the portal answers strictly within its base.
  const rawPathname = context.url.pathname;
  if (isOutsideBase(rawPathname)) {
    return new Response('Not Found', { status: 404 });
  }

  // Record the socket peer before any API call, so the server-side calls made
  // for this request carry the end client (lib/ssrClient.ts). Astro throws when
  // the adapter has no client address; the calls then simply carry none.
  rememberSsrClientPeer(context.request, readClientAddress(context));

  // context.url.pathname includes the configured base (e.g. /portal/login); strip it
  // so the route checks below stay base-agnostic, and re-apply withBase on redirect.
  const pathname = stripBase(rawPathname);
  const hasSession = hasPortalSessionCookie(context.request);

  // Per-request nonce for the single runtime-themed `<style>` element the
  // proposal/invoice documents emit (partner accent colour). Generated before
  // `next()` so pages can read it off locals while rendering.
  context.locals.cspNonce = randomBytes(16).toString('base64');

  if (pathname === '/') {
    if (!hasSession) {
      return context.redirect(withBase('/login'), 302);
    }
    return context.redirect(
      withBase(await authenticatedLanding(context.request)),
      302
    );
  }

  if (isProtectedPath(pathname)) {
    if (!hasSession) {
      return context.redirect(loginWithNext(pathname, context.url.search), 302);
    }

    // #5320 — a disabled ACCOUNT is not a page-level load failure. Without this
    // every signed-in page except /quotes (which carried its own hand-rolled
    // check) rendered the API's raw "Account is not active" string inline. The
    // branding lookup is memoized per request (lib/server.ts), so the layout's
    // own branding load reuses this response rather than issuing a second one.
    //
    // This guard is a PRESENTATION gate, not the access-control boundary: the
    // API refuses every portal data call from a disabled account on its own
    // (PORTAL_ACCOUNT_INACTIVE), and this page never gets data without it. So
    // it deliberately fails OPEN when the branding lookup itself fails or times
    // out (loadPortalBrandingWithStatus falls back to defaultBranding with
    // accountDisabled: false after 3s) — an unreachable API degrades the
    // customer to the pre-#5320 experience, never to data they may not see.
    // Failing closed here would instead bounce every healthy customer to
    // "Account disabled" during a branding blip, which is the worse lie.
    // middleware.test.ts locks both halves of that choice in.
    if (requiresAccountStatusGuard(pathname)) {
      const { accountDisabled, sessionRejected } = await loadPortalBrandingWithStatus(context.request);
      if (accountDisabled) {
        return redirectToAccountDisabled(context);
      }
      // The API already refused this cookie as a session. Every page would get
      // the same 401 on its own calls and then redirect here anyway, so stop
      // now: one refused cookie costs one round of API calls, not one per call
      // the page makes.
      if (sessionRejected) {
        return redirectToLoginAfter401(context);
      }
    }
  }

  // The Microsoft sign-in callback (W4 #11381, D3) sets the session cookie and
  // lands here on /login?sso=signed_in. That page must render: its island reads
  // the `next` path kept in sessionStorage (which the server cannot see) and
  // navigates there through safeNextPath. Every other signed-in /login bounces.
  const oidcSignedInLanding = pathname === '/login' && context.url.searchParams.get('sso') === 'signed_in';
  if (hasSession && authOnlyPaths.has(pathname) && !oidcSignedInLanding) {
    return context.redirect(
      withBase(await authenticatedLanding(context.request)),
      302
    );
  }

  const response = await next();
  const headers = new Headers(response.headers);

  // Dev hydration fix: `astro dev` does NOT emit Astro's `security.csp` hash-based
  // policy (hashing only runs at build), so the strict `script-src 'self'` fallback
  // blocks Vite/Astro's inline hydration bootstrap. That left the public quote
  // `client:load` island un-hydrated (kept its `ssr` attribute) and the Accept /
  // Decline buttons firing zero network calls. resolvePortalCspHeader drops CSP in
  // local dev (so HMR + hydration work) while keeping production strict via Astro
  // hashes. Set CSP_STRICT_DEV=1 to opt back into enforcement locally.
  const isDev = import.meta.env.DEV;
  const decision = resolvePortalCspHeader({
    existingCsp: headers.get('Content-Security-Policy'),
    isDev,
    strictDev: readFlag('CSP_STRICT_DEV'),
    fallback: buildFallbackCspDirectives({ isDev }),
    styleNonce: context.locals.cspNonce
  });
  // Trust Center W03a: the embed card is the ONE framable surface. Only a loaded 200 whose page set a non-empty
  // live allowlist gets `frame-ancestors <origins>`, and X-Frame-Options is dropped only when that enforced CSP was
  // actually emitted — in dev without CSP_STRICT_DEV the CSP is deleted, and dropping XFO there would leave the card
  // with no framing control at all (quorum A4). Every other case keeps 'none' + DENY.
  const isEmbed = pathname.startsWith('/trust/embed/');
  const embedOrigins = isEmbed && response.status === 200 ? (context.locals.trustEmbedOrigins ?? []) : [];
  let framable = false;
  if (decision.action === 'delete') {
    headers.delete('Content-Security-Policy');
  } else if (embedOrigins.length > 0) {
    try {
      headers.set('Content-Security-Policy', withFrameAncestors(decision.value, embedOrigins));
      framable = true;
    } catch (err) {
      // Fail closed: an origin that is not a normalized https origin never reaches a header.
      console.error('[portal] refusing an invalid trust embed origin; keeping frame-ancestors none', { pathname, err });
      headers.set('Content-Security-Policy', withFrameAncestors(decision.value, []));
    }
  } else {
    headers.set('Content-Security-Policy', isEmbed ? withFrameAncestors(decision.value, []) : decision.value);
  }
  applyBaseSecurityHeaders(headers);
  if (framable) headers.delete('X-Frame-Options');

  // Token-bearing public document pages (/quote/<token>, /invoice/<token> and
  // its checkout-return trampoline): the URL itself is the capability, so it
  // must never land in referrer headers, shared caches, or search indexes.
  // strict-origin-when-cross-origin (the base policy) still sends the full
  // token url on same-origin navigation — no-referrer does not.
  //
  // Self-registration (W6 plan D9): /request-access/verify carries its token in
  // the fragment, and /accept-invite carries an invite token in the query
  // (the instant-mode handoff lands there too). Neither may be cached, indexed
  // or leaked through a referrer.
  if (
    pathname.startsWith('/quote/') || pathname.startsWith('/agreement/') || pathname.startsWith('/invoice/') || pathname.startsWith('/autopay/')
    || pathname === '/request-access/verify' || pathname === '/accept-invite'
  ) {
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    headers.set('Cache-Control', 'no-store');
  }

  // Public trust pages (spec trust-center §8): shareable and cacheable, unlike token pages. The
  // layout owns the robots meta from the page's search_indexable flag; the header mirrors the
  // conservative default so a crawler that ignores meta still gets noindex unless the page opted in
  // (the API sets X-Robots-Tag on the data itself). Previews are drafts: never cached, never indexed.
  if (isEmbed) {
    // The embed's framing policy is live (an origin removed from the allowlist must stop framing on the next load),
    // so neither the card nor its 404 is ever cached; an embed is never a search result of its own.
    headers.set('Cache-Control', 'no-store');
    headers.set('X-Robots-Tag', 'noindex');
  } else if (pathname.startsWith('/trust/preview/')) {
    headers.set('Cache-Control', 'no-store');
    headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    headers.set('Referrer-Policy', 'no-referrer');
  } else if (pathname.startsWith('/trust/access/')) {
    // Gated-document token pages (Trust Center W2, amendment 32): the token rides in the URL fragment, so
    // never cache, never index, and never leak the page URL to a third party.
    headers.set('Cache-Control', 'no-store');
    headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    headers.set('Referrer-Policy', 'no-referrer');
  } else if (pathname.startsWith('/trust/')) {
    // Only a fully loaded card page is shareable-cacheable; 404s and the degraded
    // shell (card fetch failed) must not be pinned in shared caches.
    headers.set(
      'Cache-Control',
      response.status === 200 && context.locals.trustCacheable === true
        ? 'public, max-age=300, stale-while-revalidate=600'
        : 'no-store'
    );
  }

  // #3906 — dev only: Astro hardcodes a few dev-server URLs straight into the
  // rendered HTML (`/@vite/client`, the island's `component-url` / `renderer-url` /
  // `before-hydration-url`, the `/src/styles/*` stylesheet). Vite's `base` — which
  // the `breeze:portal-dev-base` plugin in astro.config.mjs sets — covers the rest
  // of the module graph but never reaches those, and they are precisely the entry
  // points that start hydration. Behind the worktree stack's path-routed Caddy an
  // unprefixed entry point resolves against the *web* app, so the island stays
  // dead while the SSR'd markup still looks right. Buffering the body costs dev
  // streaming only; a production build ships base-prefixed bundled assets and
  // never enters this branch. shouldPrefixDevAssetUrls carries the conditions
  // (and the reason each one matters) so they stay unit-testable.
  let body: BodyInit | null = response.body;
  if (
    shouldPrefixDevAssetUrls({
      isDev,
      hasBody: response.body !== null,
      contentType: headers.get('Content-Type')
    })
  ) {
    body = prefixDevAssetUrls(await response.text());
    // The rewritten body is longer than the original; a stale Content-Length
    // would truncate it.
    headers.delete('Content-Length');
  }

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
});
