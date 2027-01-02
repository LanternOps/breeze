import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';
import node from '@astrojs/node';
import sentry from '@sentry/astro';
import { createRequire } from 'node:module';
import path from 'node:path';
import { zodJitlessAlias } from '../../packages/shared/zodJitlessAlias.mjs';
import { browserModuleLimit } from '../../packages/shared/browserModuleLimit.mjs';
import { sharedTreeShaking } from '../../packages/shared/sharedTreeShaking.mjs';
import { decimalJsLightAlias } from './src/lib/decimalJsLightAlias.mjs';
import { englishTexts } from './src/lib/i18n/englishTexts.mjs';

// monaco-editor >=0.56's package.json `exports` map only publishes
// `"./*.js"` / `"./*"` -> `esm/vs/*.js` — it no longer exposes the AMD
// `min/vs/**` assets (including CSS) via any subpath specifier, so a plain
// `import 'monaco-editor/min/vs/editor/editor.main.css'` fails module
// resolution under Vite/rolldown. Resolve the package root via the bare
// `"monaco-editor"` specifier (allowed by `exports["."]`) and alias the old
// CSS specifier to its on-disk path directly, bypassing the exports map.
// See src/lib/monacoLoader.ts for why this file is imported
// at build time (hashed <link> in <head> instead of a runtime-injected
// <style>, for CSP reasons) and scripts/copy-monaco-assets.ts, which copies
// the same `min/vs` directory into `public/monaco/vs` for the AMD loader.
const require = createRequire(import.meta.url);
const monacoRoot = path.dirname(path.dirname(path.dirname(require.resolve('monaco-editor'))));
const monacoEditorMainCss = path.join(monacoRoot, 'min/vs/editor/editor.main.css');

const sentryDsn = process.env.PUBLIC_SENTRY_DSN_WEB ?? process.env.SENTRY_DSN_WEB;
const sentryIntegration = sentryDsn
  ? [
      sentry({
        dsn: sentryDsn,
        environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'production',
        release: process.env.SENTRY_RELEASE,
        sourceMapsUploadOptions: {
          org: process.env.SENTRY_ORG,
          project: process.env.SENTRY_PROJECT,
          authToken: process.env.SENTRY_AUTH_TOKEN,
          enabled: Boolean(process.env.SENTRY_AUTH_TOKEN)
        }
      })
    ]
  : [];

// HelpPanel.tsx embeds the docs site in an <iframe>; without an explicit
// frame-src the browser falls back to `default-src 'self'` and blocks it.
// `blob:` is a defensive allowance for same-origin app-created blob iframes
// (originally the quote PDF preview, since removed — see resolveFrameSrcDirective
// in ./src/lib/csp.ts for the full rationale).
// This config is plain ESM evaluated before the TS pipeline, so we can't reuse
// resolveFrameSrcDirective from ./src/lib/csp.ts — keep the semantics in sync.
// The Network Proxy tunnel origin (TUNNEL_ORIGIN_TEMPLATE) is deliberately NOT
// here: the image is built once for every region, so src/middleware.ts adds it
// to this directive at runtime (widenCspFrameSrc, #11300).
const frameSrcDirective = (() => {
  const sources = new Set(["'self'", 'blob:', 'https://docs.breezermm.com']);
  try {
    if (process.env.PUBLIC_DOCS_URL) {
      const { protocol, origin } = new URL(process.env.PUBLIC_DOCS_URL);
      if (protocol === 'http:' || protocol === 'https:') sources.add(origin);
    }
  } catch {
    // Ignore invalid PUBLIC_DOCS_URL and fall back to the default origin.
  }
  return `frame-src ${Array.from(sources).join(' ')}`;
})();

export default defineConfig({
  output: 'server',
  devToolbar: {
    enabled: false
  },
  adapter: node({
    mode: 'standalone'
  }),
  security: {
    csp: {
      directives: [
        "default-src 'self'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
        "object-src 'none'",
        frameSrcDirective,
        "worker-src 'self' blob:",
        // Keep the bare `https:` — the public /quick page loads partner-supplied
        // logo URLs. See the matching comment in src/middleware.ts for the
        // privacy-beacon risk that is knowingly accepted here.
        "img-src 'self' data: blob: https:",
        "font-src 'self' data:",
        "connect-src 'self' https: ws: wss:"
      ],
      scriptDirective: {
        // Astro auto-hashes every build-time inline script it emits (client
        // islands, hydration bootstrap, is:inline). We carry NO hand-pinned
        // sha256 hashes here: a 2026-06-19 spike (#1232) proved the previous
        // two pins were dead on Astro 6.4.7 — removing them and driving real
        // <ClientRouter> view-transition swaps produced zero CSP violations.
        // The real-browser CSP drift guard (apps/web/scripts/check-csp-violations.ts,
        // run in CI) is the safety net: if a future Astro version introduces a
        // runtime-only inline script needing a hash, the guard fails loudly
        // instead of breaking silently in production.
        resources: [
          "'self'",
          'https://static.cloudflareinsights.com',
        ]
      },
      styleDirective: {
        // 'unsafe-inline' required because xterm.js injects dynamic inline
        // styles at runtime for terminal colors, cursor, and cell rendering.
        // These cannot be pre-hashed at build time.
        resources: ["'self'", "'unsafe-inline'"]
      }
    }
  },
  integrations: [
    ...sentryIntegration,
    react()
  ],
  server: {
    port: 4321,
    host: '0.0.0.0',
    allowedHosts: ['2breeze.app']
  },
  vite: {
    plugins: [tailwindcss(), englishTexts(), browserModuleLimit(), sharedTreeShaking()],
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: [
        { find: 'monaco-editor/min/vs/editor/editor.main.css', replacement: monacoEditorMainCss },
        // Bare `zod` -> jitless shim so no browser entry probes `new Function` (#9972).
        zodJitlessAlias,
        // recharts' decimal.js-light -> ESM build, so Monaco's global AMD
        // `define` can't hijack its UMD export (see src/lib/decimalJsLightAlias.mjs).
        decimalJsLightAlias
      ]
    },
    optimizeDeps: {
      include: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'zustand', 'zustand/middleware']
    },
    ssr: {
      noExternal: ['@tanstack/react-query'],
      external: ['@novnc/novnc']
    },
    server: {
      allowedHosts: 'all',
      proxy: {
        '/api': {
          target: process.env.API_URL || 'http://localhost:3001',
          changeOrigin: true,
          ws: true,
          rewrite: (path) => (path.startsWith('/api/v1') ? path : path.replace(/^\/api/, '/api/v1'))
        },
        '^/s/': {
          target: process.env.API_URL || 'http://localhost:3001',
          changeOrigin: true
        }
      }
    }
  }
});
