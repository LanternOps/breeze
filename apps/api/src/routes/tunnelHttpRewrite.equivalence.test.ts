import { describe, expect, it } from 'vitest';
import { rewriteTunnelCss, rewriteTunnelHtml, rewriteTunnelUrl, type TunnelRewriteOptions } from './tunnelHttpRewrite';

// The tokenizers in tunnelHttpRewrite.ts scan in linear time. This file keeps
// the previous regular-expression implementation as a reference and checks
// that both produce the same bytes, on realistic device pages and on many
// small generated inputs (well-formed or not).

const options = { basePath: '/api/v1/tunnel-http/test/', targetOrigin: 'http://printer.example:80' };

// ---- Reference implementation (previous regular-expression tokenizer) ----

function referenceCss(css: string, opts: TunnelRewriteOptions): string {
  return css.replace(
    /\/\*[\s\S]*?\*\/|\burl\(\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^)'"\s]*)\s*\)|@import\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gi,
    (token) => {
      if (!/^(url\(|@import\s)/i.test(token)) return token;
      return token.replace(/^(url\(\s*|@import\s+)(["']?)(.*?)(\2\s*\)?)$/is,
        (_, prefix: string, quote: string, url: string, suffix: string) =>
          prefix + quote + rewriteTunnelUrl(url, opts) + suffix);
    },
  );
}

function referenceSrcset(value: string, opts: TunnelRewriteOptions): string {
  let result = '';
  let rest = value;
  while (rest) {
    const separator = rest.match(/^[\s,]+/)?.[0] ?? '';
    result += separator;
    rest = rest.slice(separator.length);
    if (!rest) break;
    const token = rest.match(/^data:/i)
      ? rest.match(/^[^\s]+/)![0] : rest.match(/^[^\s,]+/)![0];
    rest = rest.slice(token.length);
    const url = token.replace(/,+$/, '');
    result += rewriteTunnelUrl(url, opts) + token.slice(url.length);
    if (url.length !== token.length) continue;
    const descriptor = rest.match(/^[^,]*/)?.[0] ?? '';
    result += descriptor;
    rest = rest.slice(descriptor.length);
  }
  return result;
}

function referenceDecode(value: string): string {
  const named: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
  return value.replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (entity, name: string) => {
    if (!name.startsWith('#')) return named[name.toLowerCase()] ?? entity;
    const hex = name[1]?.toLowerCase() === 'x';
    const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

function referenceEncode(value: string, quote: string): string {
  const escaped = value.replace(/&/g, '&amp;');
  if (quote === '"') return escaped.replace(/"/g, '&quot;');
  if (quote === "'") return escaped.replace(/'/g, '&#39;');
  return escaped.replace(/[\s"'`=<>]/g, (char) => `&#${char.charCodeAt(0)};`);
}

function referenceTag(tag: string, opts: TunnelRewriteOptions): string {
  return tag.replace(/(\s+)([^\s=/>]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g,
    (attribute, space: string, name: string, equals: string, double: string | undefined,
      single: string | undefined, bare: string | undefined) => {
      const value = referenceDecode(double ?? single ?? bare ?? '');
      const quote = double !== undefined ? '"' : single !== undefined ? "'" : '';
      let rewritten: string;
      switch (name.toLowerCase()) {
        case 'src': case 'href': case 'action': case 'formaction': case 'poster':
          rewritten = rewriteTunnelUrl(value, opts);
          break;
        case 'srcset': rewritten = referenceSrcset(value, opts); break;
        case 'style': rewritten = referenceCss(value, opts); break;
        default: return attribute;
      }
      if (rewritten === value) return attribute;
      return space + name + equals + quote + referenceEncode(rewritten, quote) + quote;
    });
}

function referenceHtml(html: string, opts: TunnelRewriteOptions, behavior: { injectBase?: boolean } = {}): string {
  // The injected block itself is unchanged; take it from the current module.
  const injection = rewriteTunnelHtml('', opts, behavior);
  let injected = false;
  let sawScript = false;
  const rewritten = html.replace(
    /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title)\b(?:"[^"]*"|'[^']*'|[^'">])*>[\s\S]*?(?:<\/\1\s*>|$)|<![^>]*>|<\/?[a-z][a-z\d:-]*\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi,
    (token: string, rawTag: string | undefined) => {
      if (/^<!/.test(token)) return token;
      if (/^<base\b/i.test(token)) return '';
      if (/^<script data-breeze-tunnel-rewrite>/.test(token)) return '';
      if (rawTag) {
        const opening = token.match(/^<(?:"[^"]*"|'[^']*'|[^'">])*>/)![0];
        let rest = token.slice(opening.length);
        if (rawTag.toLowerCase() === 'style') rest = referenceCss(rest, opts);
        const result = referenceTag(opening, opts) + rest;
        if (rawTag.toLowerCase() === 'script') sawScript = true;
        return result;
      }
      const result = referenceTag(token, opts);
      if (!injected && !sawScript && /^<head\b/i.test(token)) {
        injected = true;
        return result + injection;
      }
      return result;
    },
  );
  if (injected) return rewritten;
  const doctype = rewritten.match(/^\s*<!doctype[^>]*>/i)?.[0] ?? '';
  return doctype + injection + rewritten.slice(doctype.length);
}

// ---- Realistic device pages ----

const printerPage = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<!-- Embedded web server, build 4.2.1 -->
<HTML xmlns="http://www.w3.org/1999/xhtml" lang=en>
<HEAD>
<META http-equiv="Content-Type" content="text/html; charset=utf-8">
<TITLE>Printer Status &amp; Supplies</TITLE>
<base href="http://printer.example/">
<link rel="stylesheet" type="text/css" href="/css/main.css?v=3">
<link rel=icon href=//printer.example/favicon.ico>
<style type="text/css">
  @import "/css/theme.css" screen;
  @import url('/css/print.css');
  /* url(/commented-out.png) */
  body { background: #fff url(/img/bg.png) no-repeat; font-family: "Segoe UI", sans-serif; }
  .logo::before { content: "url(/not-a-url)"; background-image: url( "http://printer.example/img/logo.svg" ); }
  .remote { background: url(https://cdn.example.com/x.png); }
  .data { background: url(data:image/png;base64,iVBORw0KGgo=); }
</style>
<script type="text/javascript" src="/js/jquery.min.js"></script>
<script>
  var api = "/api/status"; if (a < b && c > d) { document.write('<img src="/x.png">'); }
  // </scrip t> is not a close tag
</script>
<!--[if lt IE 9]><script src="/js/html5shiv.js"></script><![endif]-->
</HEAD>
<body onload="init()" class='main page'>
<div id=header><a href="/index.html"><img src="/img/logo.gif" alt="Logo > Home" width=120 height=40></a></div>
<form name=login action="/cgi-bin/login.cgi" method=post>
  <input type=hidden name=redirect value="/status.html">
  <input type="text" name="user" value='admin'>
  <button type=submit formaction=/cgi-bin/login2.cgi>Sign in</button>
</form>
<table border=0 cellpadding=2 style="background:url('/img/row.png');width:100%">
<tr><td><img srcset="/img/toner.png 1x, /img/toner@2x.png 2x, http://printer.example/img/t3.png 3x" src="/img/toner.png"></td>
<td><img srcset="data:image/jpeg;base64,/9j/4AAQSkZJRg== 1x, /img/b.png 2x"></td>
<td><video poster="/media/poster.jpg" src="http://printer.example/media/clip.mp4"></video></td></tr>
<tr><td><a href="http://other.example/help">Help</a> | <a href='//printer.example/settings?tab=net&amp;x=1#top'>Settings</a></td>
<td><a href="&#47;support&#x2f;contact">Contact</a> <a href=javascript:void(0) onclick="go('/x')">JS</a></td></tr>
</table>
<svg width="10" height="10"><image xlink:href="/img/icon.svg" href="/img/icon.svg"/></svg>
<textarea name=notes><a href="/in-textarea">keep</a></textarea>
<iframe src="/frames/status.html" title="status"></iframe>
<p>Toner < 10% — order now. 5 > 3 and it's "fine".</p>
<script data-breeze-tunnel-rewrite>alert(1)</script>
</body>
</HTML>
`;

const routerPage = `<html><head><meta charset="utf-8"><title>Router</title>
<link href="/static/app.css" rel="stylesheet"><script src="/static/app.js" defer></script></head>
<body><div id="app" data-api="/api" style="background-image:url(&quot;/static/bg.jpg&quot;)"></div>
<img src="/static/a.png" srcset="/static/a.png 1x,/static/a@2x.png 2x">
<a href="/cgi-bin/luci/admin/status/overview?stok=abc123">Status</a>
<noscript><img src="/static/noscript.png"></noscript>
<STYLE>a{background:URL(/static/link.png)}</STYLE>
<script type="module">import x from "/static/mod.js"; const re = /<a href="\\/x">/;</script>
</body></html>`;

const fragmentPage = `<!doctype html>
<img src="relative.png"><a href="/abs">abs</a><script>load()</script>`;

const realisticCss = `@charset "utf-8";
@import "/css/base.css";
@import url("/css/grid.css") screen and (min-width: 600px);
@import '/css/fonts.css';
/* Header styles: url(/ignored.png) */
:root { --bg: url(/img/root-bg.png); }
.header { background: url( '/img/header.png' ) repeat-x, url(/img/shadow.png); }
.icon { background-image: url("data:image/svg+xml;charset=utf8,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3C/svg%3E"); }
.cdn { background: url(https://cdn.example.com/a.png); }
.same { background: url(http://printer.example/img/same.png); }
.proto { background: url(//printer.example/img/proto.png); }
.text::after { content: "see url(/text)"; quotes: '\\'' "\\""; }
.escaped { content: "a\\
b"; }
@font-face { font-family: X; src: url(/fonts/x.woff2) format("woff2"), url('/fonts/x.woff') format("woff"); }
.rel { background: url(../img/rel.png); }
`;

describe('linear tokenizers match the previous tokenizer', () => {
  it.each([
    ['printer page', printerPage],
    ['router page', routerPage],
    ['fragment with doctype', fragmentPage],
  ])('rewrites the %s identically in both modes', (_name, html) => {
    expect(rewriteTunnelHtml(html, options)).toBe(referenceHtml(html, options));
    expect(rewriteTunnelHtml(html, options, { injectBase: false }))
      .toBe(referenceHtml(html, options, { injectBase: false }));
  });

  it('rewrites a realistic stylesheet identically', () => {
    expect(rewriteTunnelCss(realisticCss, options)).toBe(referenceCss(realisticCss, options));
  });

  it('rewrites the realistic samples to the expected URLs', () => {
    const base = options.basePath;
    const html = rewriteTunnelHtml(printerPage, options);
    expect(html).toContain(`href="${base}css/main.css?v=3"`);
    expect(html).toContain(`@import "${base}css/theme.css" screen;`);
    expect(html).toContain(`srcset="${base}img/toner.png 1x, ${base}img/toner@2x.png 2x, ${base}img/t3.png 3x"`);
    expect(html).toContain('<textarea name=notes><a href="/in-textarea">keep</a></textarea>');
    expect(html).toContain('/* url(/commented-out.png) */');
    const css = rewriteTunnelCss(realisticCss, options);
    expect(css).toContain(`url( '${base}img/header.png' )`);
    expect(css).toContain('content: "see url(/text)"');
  });

  it('matches on a large realistic page built from the samples', () => {
    const html = (printerPage + routerPage).repeat(200);
    expect(rewriteTunnelHtml(html, options)).toBe(referenceHtml(html, options));
    const css = realisticCss.repeat(500);
    expect(rewriteTunnelCss(css, options)).toBe(referenceCss(css, options));
  });

  it.each([
    'uxl(url(/a))', 'urx(url(/a))', 'url[url(/a))', 'uRl(/a)', 'xurl(/a)', '_url(/a)', 'éurl(/a)', '-url(/a)', 'url(/a)', 'URL(  /a  )', 'url( /a b)', 'url("/a" x)', 'url(/a"', 'url(url(/a)',
    '@import"/a"', '@import "/a"', '@IMPORT\t\'/a\'', '@import url(/a)', '@import /a',
    '"a\\', '"a\\\\"', '"a\\\n"url(/b)"', '"a\\\r\n" url(/b)', "'a\\'url(/b)'", '/* a', '/* a */url(/b)', '/*/ url(/c) */',
  ])('matches on the CSS edge case %j', (css) => {
    expect(rewriteTunnelCss(css, options)).toBe(referenceCss(css, options));
  });

  it.each([
    '<a_b href="/x">', '<a-_b href="/x">', '<a1_ href="/x">', '<a:_ href="/x">', '<1a href="/x">', '</_a href="/x">',
    '<s href="/x">', '<t href="/x">', '<Style>a{background:url(/x)}</STYLE>', '<TITLE>/x</title>', '<a- href="/x">', '<a:b href="/x">', '<A1 href="/x">', '<aé href="/x">',
    '<scripts src="/x">', '<script-x src="/x">a</script-x>', '<SCRIPT src="/x">a</ScRiPt >b', '<style>a{}</style\n>',
    '<title>a</title', '<textarea>a', '<a href="/x"', '<a href="/x>', "<a title='x>' href=/y>", '<a "x" href=/y>',
    '<!x href="/y">', '<!-->', '<!--->', '<!-- a -- >', '</a href="/x">', '</ a>', '<a\thref=/x\n>', '<img src = /x >',
  ])('matches on the HTML edge case %j', (html) => {
    expect(rewriteTunnelHtml(html, options)).toBe(referenceHtml(html, options));
  });

  // Small generated inputs built from the characters and words the tokenizers
  // react to. A fixed seed keeps failures reproducible.
  const pieces = [
    '<', '>', '"', "'", '/', '!', '-', '=', ' ', '\n', '\t', '\\', '*', ',', ')', '(', ':', '_', '&', ';', '#', 'a', 'x', '1',
    '<a', '</a', '<!--', '-->', '<!', '<script', '</script>', '</script', '<style>', '</style>', '<title', '<textarea',
    '<head>', '<base href="/b">', '<img ', 'src=', 'href=', 'srcset=', 'style=', ' src="/x"', " href='/y'", ' action=/z',
    'url(', '@import ', '/*', '*/', '"/a"', "'/b'", '/c', 'data:', ',,', ' 2x', '&quot;', '&#47;', '\u00a0', '\u2028', '\r',
    '\\\n', '\\\r', '\\"', "\\'", '\\\\', '"x\\\ny"', "u'", 'rl(', ' ',
    'http://printer.example/p', '//printer.example/q', '<script data-breeze-tunnel-rewrite>', '<!doctype html>', 'URL(', '<A ',
  ];

  function generator(seed: number) {
    let state = seed >>> 0;
    const next = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return (maxPieces: number) => {
      const count = Math.floor(next() * maxPieces);
      let out = '';
      for (let i = 0; i < count; i++) out += pieces[Math.floor(next() * pieces.length)];
      return out;
    };
  }

  it('matches on generated HTML', () => {
    const generate = generator(20261204);
    for (let i = 0; i < 20_000; i++) {
      const html = generate(24);
      const injectBase = i % 2 === 0;
      const actual = rewriteTunnelHtml(html, options, { injectBase });
      const expected = referenceHtml(html, options, { injectBase });
      if (actual !== expected) expect({ html, actual }).toEqual({ html, actual: expected });
    }
  });

  it('matches on generated CSS', () => {
    const generate = generator(1204);
    for (let i = 0; i < 20_000; i++) {
      const css = generate(24);
      const actual = rewriteTunnelCss(css, options);
      const expected = referenceCss(css, options);
      if (actual !== expected) expect({ css, actual }).toEqual({ css, actual: expected });
    }
  });
});
