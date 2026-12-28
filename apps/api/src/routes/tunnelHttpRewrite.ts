/** URL rewriting for an HTTP tunnel. The target comes only from the session row. */
export interface TunnelRewriteOptions {
  basePath: string;
  targetOrigin: string;
}

// Keep this function self-contained: its source is also used by the browser shim,
// so server-rendered and dynamically requested URLs use exactly the same mapping.
export function rewriteTunnelUrl(value: string, options: TunnelRewriteOptions): string {
  const url = value.trim();
  const rootRelative = url.startsWith('/') && !url.startsWith('//');
  if (!rootRelative && !/^(https?:)?\/\//i.test(url)) return value;
  try {
    const target = new URL(options.targetOrigin);
    const parsed = new URL(url, target);
    if (!['http:', 'https:'].includes(parsed.protocol)) return value;
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    const targetPort = target.port || (target.protocol === 'https:' ? '443' : '80');
    if (parsed.hostname !== target.hostname || port !== targetPort) return value;
    // Dot segments (including percent-encoded ones) must not escape the tunnel.
    if (parsed.pathname.startsWith(options.basePath)) {
      return parsed.pathname + parsed.search + parsed.hash;
    }
    return options.basePath + parsed.pathname.slice(1) + parsed.search + parsed.hash;
  } catch {
    return value;
  }
}

// Character codes and expressions shared by the tokenizers below. Every scan
// in this file is linear in its input: the body comes from the device, is
// rewritten synchronously, and may be malformed or unbalanced.
const EXCLAMATION = 0x21;
const DOUBLE_QUOTE = 0x22;
const SINGLE_QUOTE = 0x27;
const OPEN_PAREN = 0x28;
const CLOSE_PAREN = 0x29;
const STAR = 0x2a;
const COMMA = 0x2c;
const SLASH = 0x2f;
const GREATER_THAN = 0x3e;
const AT_SIGN = 0x40;
const BACKSLASH = 0x5c;
const UNDERSCORE = 0x5f;
const WHITESPACE_RUN = /\s*/y;

function isAsciiLetter(code: number): boolean {
  const lower = code | 0x20;
  return lower >= 0x61 && lower <= 0x7a;
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/** A `\w` character, as used by `\b`. */
function isWordCharacter(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code) || code === UNDERSCORE;
}

function skipWhitespace(text: string, from: number): number {
  const code = text.charCodeAt(from);
  // Every `\s` character is at or below U+0020 or at or above U+00A0.
  if (code > 0x20 && code < 0xa0) return from;
  WHITESPACE_RUN.lastIndex = from;
  WHITESPACE_RUN.exec(text);
  return WHITESPACE_RUN.lastIndex;
}

function isLineTerminator(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

/**
 * `indexOf` for a series of non-decreasing start positions: a result is reused
 * while it is still ahead of the start, so no part of the text is searched twice.
 */
function forwardIndexOf(text: string, needle: string): (from: number) => number {
  let searchedFrom = Number.POSITIVE_INFINITY;
  let found = -1;
  return (from) => {
    if (from >= searchedFrom && (found === -1 || found >= from)) return found;
    searchedFrom = from;
    found = text.indexOf(needle, from);
    return found;
  };
}

const CSS_IMPORT_START = /@import/iy;
const CSS_UNQUOTED_URL_STOP = /[)'"\s]/g;

/**
 * Split CSS into comments, quoted strings, url(...) and @import "..." tokens,
 * exactly as this expression would, and pass each token to `replace`:
 *
 *   /\/\*[\s\S]*?\*\/|\burl\(\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^)'"\s]*)\s*\)
 *    |@import\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gi
 *
 * Text outside tokens is kept as is. An unterminated comment or string is
 * text, as it was for the expression.
 */
function replaceCssTokens(css: string, replace: (token: string) => string): string {
  const length = css.length;
  const findCommentEnd = forwardIndexOf(css, '*/');
  // A string that never closes covers later quotes of the same kind only as
  // escaped characters, so a string starting at one of them joins it and never
  // closes either. Remember the last such string per quote kind.
  const unclosed = {
    [DOUBLE_QUOTE]: { from: -1, at: -1 },
    [SINGLE_QUOTE]: { from: -1, at: -1 },
  };
  // An unquoted url( value ends at the same stop character for every start
  // before that character, so the result is shared.
  let unquoted = { from: -1, stop: -1, end: -1 };

  const quotedEnd = (start: number): number => {
    const quote = css.charCodeAt(start) as typeof DOUBLE_QUOTE | typeof SINGLE_QUOTE;
    const failed = unclosed[quote];
    if (start >= failed.from && start < failed.at) return -1;
    for (let i = start + 1; i < length; i++) {
      const code = css.charCodeAt(i);
      if (code === quote) return i + 1;
      if (code === BACKSLASH) {
        // An escape takes any next character except a line terminator.
        if (i + 1 >= length || isLineTerminator(css.charCodeAt(i + 1))) {
          unclosed[quote] = { from: start, at: i };
          return -1;
        }
        i++;
      }
    }
    unclosed[quote] = { from: start, at: length };
    return -1;
  };

  const unquotedUrlEnd = (start: number): number => {
    if (start >= unquoted.from && start <= unquoted.stop) return unquoted.end;
    CSS_UNQUOTED_URL_STOP.lastIndex = start;
    const stop = CSS_UNQUOTED_URL_STOP.exec(css)?.index ?? length;
    const close = skipWhitespace(css, stop);
    const end = close < length && css.charCodeAt(close) === CLOSE_PAREN ? close + 1 : -1;
    unquoted = { from: start, stop, end };
    return end;
  };

  const urlEnd = (start: number): number => {
    // `\burl\(`: case-insensitive "url(" with no word character before it.
    if ((css.charCodeAt(start + 1) | 0x20) !== 0x72 || (css.charCodeAt(start + 2) | 0x20) !== 0x6c
      || css.charCodeAt(start + 3) !== OPEN_PAREN) return -1;
    if (start > 0 && isWordCharacter(css.charCodeAt(start - 1))) return -1;
    const value = skipWhitespace(css, start + 4);
    const code = css.charCodeAt(value);
    if (code !== DOUBLE_QUOTE && code !== SINGLE_QUOTE) return unquotedUrlEnd(value);
    const end = quotedEnd(value);
    if (end < 0) return -1;
    const close = skipWhitespace(css, end);
    return close < length && css.charCodeAt(close) === CLOSE_PAREN ? close + 1 : -1;
  };

  const importEnd = (start: number): number => {
    CSS_IMPORT_START.lastIndex = start;
    if (!CSS_IMPORT_START.test(css)) return -1;
    const value = skipWhitespace(css, start + 7);
    const code = css.charCodeAt(value);
    if (value === start + 7 || (code !== DOUBLE_QUOTE && code !== SINGLE_QUOTE)) return -1;
    return quotedEnd(value);
  };

  const tokenEnd = (start: number): number => {
    const code = css.charCodeAt(start);
    if (code === SLASH) {
      if (css.charCodeAt(start + 1) !== STAR) return -1;
      const close = findCommentEnd(start + 2);
      return close < 0 ? -1 : close + 2;
    }
    if (code === DOUBLE_QUOTE || code === SINGLE_QUOTE) return quotedEnd(start);
    if (code === AT_SIGN) return importEnd(start);
    return urlEnd(start);
  };

  let result = '';
  let copied = 0;
  for (let start = 0; start < length; start++) {
    const code = css.charCodeAt(start);
    // Only '/', quotes, '@' and 'u'/'U' can start a token.
    if (code !== SLASH && code !== DOUBLE_QUOTE && code !== SINGLE_QUOTE && code !== AT_SIGN
      && (code | 0x20) !== 0x75) continue;
    const end = tokenEnd(start);
    if (end < 0) continue;
    result += css.slice(copied, start) + replace(css.slice(start, end));
    copied = end;
    start = end - 1;
  }
  return result + css.slice(copied);
}

/** Preserve comments and ordinary strings; rewrite only CSS URL/import tokens. */
export function rewriteTunnelCss(css: string, options: TunnelRewriteOptions): string {
  return replaceCssTokens(css, (token) => {
    if (!/^(url\(|@import\s)/i.test(token)) return token;
    return token.replace(/^(url\(\s*|@import\s+)(["']?)(.*?)(\2\s*\)?)$/is,
      (_, prefix: string, quote: string, url: string, suffix: string) =>
        prefix + quote + rewriteTunnelUrl(url, options) + suffix);
  });
}

function rewriteSrcset(value: string, options: TunnelRewriteOptions): string {
  let result = '';
  let rest = value;
  while (rest) {
    const separator = rest.match(/^[\s,]+/)?.[0] ?? '';
    result += separator;
    rest = rest.slice(separator.length);
    if (!rest) break;
    // Data URL payloads can contain commas and start with '/'. Consume them as
    // one URL, otherwise a JPEG payload such as /9j/... becomes a proxy path.
    const token = rest.match(/^data:/i)
      ? rest.match(/^[^\s]+/)![0] : rest.match(/^[^\s,]+/)![0];
    rest = rest.slice(token.length);
    let urlLength = token.length;
    while (urlLength > 0 && token.charCodeAt(urlLength - 1) === COMMA) urlLength--;
    const url = token.slice(0, urlLength);
    result += rewriteTunnelUrl(url, options) + token.slice(url.length);
    if (url.length !== token.length) continue;
    const descriptor = rest.match(/^[^,]*/)?.[0] ?? '';
    result += descriptor;
    rest = rest.slice(descriptor.length);
  }
  return result;
}

// Attribute values are entity-decoded by the browser before URL/CSS parsing.
// Decode numeric references and the markup delimiters used by device templates.
function decodeAttribute(value: string): string {
  const named: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
  return value.replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (entity, name: string) => {
    if (!name.startsWith('#')) return named[name.toLowerCase()] ?? entity;
    const hex = name[1]?.toLowerCase() === 'x';
    const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

function encodeAttribute(value: string, quote: string): string {
  const escaped = value.replace(/&/g, '&amp;');
  if (quote === '"') return escaped.replace(/"/g, '&quot;');
  if (quote === "'") return escaped.replace(/'/g, '&#39;');
  return escaped.replace(/[\s"'`=<>]/g, (char) => `&#${char.charCodeAt(0)};`);
}

function rewriteTag(tag: string, options: TunnelRewriteOptions): string {
  // A match always takes a whole whitespace run, so it can only start where a
  // run starts; the lookbehind keeps the scan linear on long runs.
  return tag.replace(/(?<!\s)(\s+)([^\s=/>]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g,
    (attribute, space: string, name: string, equals: string, double: string | undefined,
      single: string | undefined, bare: string | undefined) => {
      const value = decodeAttribute(double ?? single ?? bare ?? '');
      const quote = double !== undefined ? '"' : single !== undefined ? "'" : '';
      let rewritten: string;
      switch (name.toLowerCase()) {
        case 'src': case 'href': case 'action': case 'formaction': case 'poster':
          rewritten = rewriteTunnelUrl(value, options);
          break;
        case 'srcset': rewritten = rewriteSrcset(value, options); break;
        case 'style': rewritten = rewriteTunnelCss(value, options); break;
        default: return attribute;
      }
      if (rewritten === value) return attribute;
      return space + name + equals + quote + encodeAttribute(rewritten, quote) + quote;
    });
}

function browserShim(options: TunnelRewriteOptions): string {
  // Escape '<' even though the values are server-owned, so serialized options
  // can never terminate the script element. No device JavaScript is rewritten.
  const config = JSON.stringify(options).replace(/</g, '\\u003c');
  return `<script data-breeze-tunnel-rewrite>(function(){
var options=${config};
var rewrite=${rewriteTunnelUrl.toString()};
function map(value){return typeof value==='string'||value instanceof URL?rewrite(String(value),options):value;}
// This document runs in an opaque origin, so its requests to the tunnel are
// cross-origin and send no cookies unless credentialed — the device's session
// cookie would never come back. Default tunnel requests to credentialed.
function inTunnel(value){
  try{
    var base=typeof document!=='undefined'&&document.baseURI||location.href;
    var resolved=new URL(String(value),base);
    return resolved.origin===new URL(location.href).origin&&resolved.pathname.indexOf(options.basePath)===0;
  }catch(e){return false;}
}
if(typeof fetch==='function'){
  var originalFetch=fetch;
  globalThis.fetch=function(input,init){
    if(typeof Request!=='undefined'&&input instanceof Request){
      var url=map(input.url);
      // Request has already resolved root-relative input against the frame URL.
      if(url===input.url&&typeof location!=='undefined'){
        var resolved=new URL(input.url);
        if(resolved.origin===new URL(location.href).origin)
          url=map(resolved.pathname+resolved.search+resolved.hash);
        if(url===resolved.pathname+resolved.search+resolved.hash) url=input.url;
      }
      if(url!==input.url) input=new Request(url,input);
      if(inTunnel(input.url)&&input.credentials!=='include') input=new Request(input,{credentials:'include'});
    }else{
      input=map(input);
      if(inTunnel(input)&&(!init||init.credentials===undefined)) init=Object.assign({},init,{credentials:'include'});
    }
    return originalFetch.call(this,input,init);
  };
}
if(typeof XMLHttpRequest!=='undefined'){
  var originalOpen=XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open=function(){
    var args=Array.prototype.slice.call(arguments);args[1]=map(args[1]);
    var result=originalOpen.apply(this,args);
    if(inTunnel(args[1])) this.withCredentials=true;
    return result;
  };
}
if(typeof Element!=='undefined'){
  var originalAttribute=Element.prototype.setAttribute;
  Element.prototype.setAttribute=function(name,value){
    if(/^(src|href)$/i.test(name)) value=map(value);
    return originalAttribute.call(this,name,value);
  };
}
['pushState','replaceState'].forEach(function(name){
  var original=history[name];
  history[name]=function(){
    var args=Array.prototype.slice.call(arguments);
    if(args.length>2) args[2]=map(args[2]);
    return original.apply(this,args);
  };
});
})();</script>`;
}

const OUTSIDE_QUOTES = 0;
const IN_DOUBLE_QUOTES = 1;
const IN_SINGLE_QUOTES = 2;

function nextQuoteState(state: number, code: number): number {
  if (state === OUTSIDE_QUOTES) {
    return code === DOUBLE_QUOTE ? IN_DOUBLE_QUOTES : code === SINGLE_QUOTE ? IN_SINGLE_QUOTES : OUTSIDE_QUOTES;
  }
  if (state === IN_DOUBLE_QUOTES) return code === DOUBLE_QUOTE ? OUTSIDE_QUOTES : IN_DOUBLE_QUOTES;
  return code === SINGLE_QUOTE ? OUTSIDE_QUOTES : IN_SINGLE_QUOTES;
}

/**
 * Finds the '>' that ends a tag: the first one outside a quoted value, which
 * is where `(?:"[^"]*"|'[^']*'|[^'">])*>` stops. A tag with no such '>' does
 * not end. Call `find` with non-decreasing positions.
 *
 * A scan that reaches the end of the text without a '>' is kept as its quote
 * state, advanced along with later calls. A later scan that is in the same
 * state at the same position follows the same path and fails too, so it stops
 * at once. Each character maps the three states one-to-one, so kept scans
 * never merge and at most three scans can fail: the total work is linear.
 */
class TagEndFinder {
  private position = 0;
  private readonly unterminated: number[] = [];

  constructor(private readonly text: string) {}

  find(from: number): number {
    const { text, unterminated } = this;
    if (from < this.position) unterminated.length = 0;
    for (let i = this.position; i < from && unterminated.length > 0; i++) {
      const code = text.charCodeAt(i);
      for (let k = 0; k < unterminated.length; k++) unterminated[k] = nextQuoteState(unterminated[k]!, code);
    }
    this.position = from;
    if (unterminated.includes(OUTSIDE_QUOTES)) return -1;
    let state = OUTSIDE_QUOTES;
    for (let i = from; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (state === OUTSIDE_QUOTES && code === GREATER_THAN) return i;
      state = nextQuoteState(state, code);
    }
    unterminated.push(OUTSIDE_QUOTES);
    return -1;
  }
}

/**
 * Whether a tag name starts here, as `[a-z][a-z\d:-]*\b` (case-insensitive)
 * would match: a letter, then name characters, with a word boundary after
 * some prefix of them. If any such boundary exists, one is at the end of the
 * leading run of letters and digits: that is a boundary unless the next
 * character is '_', the one word character that is not a name character
 * (':' and '-' are not word characters).
 */
function startsTagName(html: string, nameStart: number): boolean {
  if (!isAsciiLetter(html.charCodeAt(nameStart))) return false;
  let i = nameStart + 1;
  while (isAsciiLetter(html.charCodeAt(i)) || isAsciiDigit(html.charCodeAt(i))) i++;
  return html.charCodeAt(i) !== UNDERSCORE;
}

const RAW_TEXT_START = /<(script|style|textarea|title)\b/iy;
const RAW_TEXT_END: Record<string, RegExp> = {
  script: /<\/script\s*>/gi,
  style: /<\/style\s*>/gi,
  textarea: /<\/textarea\s*>/gi,
  title: /<\/title\s*>/gi,
};

interface RawTextToken { name: string; openingLength: number }

/**
 * Split HTML into comments, raw-text elements (with their body), declarations
 * and tags, exactly as this expression would, and pass each token to `replace`:
 *
 *   /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title)\b(?:"[^"]*"|'[^']*'|[^'">])*>[\s\S]*?(?:<\/\1\s*>|$)
 *    |<![^>]*>|<\/?[a-z][a-z\d:-]*\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi
 *
 * A '<' that starts no complete token stays text.
 */
function replaceHtmlTokens(html: string, replace: (token: string, raw?: RawTextToken) => string): string {
  const tagEnd = new TagEndFinder(html);
  const findDeclarationEnd = forwardIndexOf(html, '>');
  const parts: string[] = [];
  let copied = 0;
  let start = html.indexOf('<');
  while (start >= 0) {
    let end = -1;
    let raw: RawTextToken | undefined;
    const next = html.charCodeAt(start + 1);
    if (html.startsWith('<!--', start)) {
      const close = html.indexOf('-->', start + 4);
      end = close < 0 ? html.length : close + 3;
    } else if (next === EXCLAMATION) {
      const close = findDeclarationEnd(start + 2);
      end = close < 0 ? -1 : close + 1;
    } else {
      // Name characters are never quotes or '>', so the end of a tag can be
      // searched from just after the first letter of its name.
      let rawStart: RegExpExecArray | null = null;
      const lowerNext = next | 0x20;
      if (lowerNext === 0x73 || lowerNext === 0x74) { // s, t
        RAW_TEXT_START.lastIndex = start;
        rawStart = RAW_TEXT_START.exec(html);
      }
      const rawClose = rawStart ? tagEnd.find(start + 2) : -1;
      if (rawStart && rawClose >= 0) {
        const name = rawStart[1]!;
        const closing = RAW_TEXT_END[name.toLowerCase()]!;
        closing.lastIndex = rawClose + 1;
        const match = closing.exec(html);
        end = match ? match.index + match[0].length : html.length;
        raw = { name, openingLength: rawClose + 1 - start };
      } else {
        const nameStart = start + (next === SLASH ? 2 : 1);
        if (startsTagName(html, nameStart)) {
          const close = tagEnd.find(nameStart + 1);
          end = close < 0 ? -1 : close + 1;
        }
      }
    }
    if (end < 0) {
      start = html.indexOf('<', start + 1);
      continue;
    }
    parts.push(html.slice(copied, start), replace(html.slice(start, end), raw));
    copied = end;
    start = html.indexOf('<', end);
  }
  parts.push(html.slice(copied));
  return parts.join('');
}

/**
 * Rewrite markup without touching comments, script source, or raw-text elements.
 * Keep the document's spelling/quoting intact; a full HTML serializer can change
 * legacy device markup. Tokens consume quoted '>' characters and raw-text bodies.
 * WebSocket upgrades and Location setters are not supported by this HTTP bridge.
 */
export function rewriteTunnelHtml(
  html: string,
  options: TunnelRewriteOptions,
  behavior: { injectBase?: boolean } = {},
): string {
  // Host mode (spec §5): the device owns the origin, so relative URLs already
  // resolve correctly and an injected <base> would only add risk. Path mode
  // keeps it. A device's own <base> is still stripped below in both modes
  // (host-mode handling of device <base> is a W04 lab decision).
  const injectBase = behavior.injectBase ?? true;
  const injection = (injectBase ? `<base href="${options.basePath}">` : '') + browserShim(options);
  let injected = false;
  let sawScript = false;
  const rewritten = replaceHtmlTokens(html, (token, raw) => {
    if (/^<!/.test(token)) return token;
    if (/^<base\b/i.test(token)) return '';
    if (/^<script data-breeze-tunnel-rewrite>/.test(token)) return '';
    if (raw) {
      const opening = token.slice(0, raw.openingLength);
      let rest = token.slice(opening.length);
      if (raw.name.toLowerCase() === 'style') rest = rewriteTunnelCss(rest, options);
      const result = rewriteTag(opening, options) + rest;
      if (raw.name.toLowerCase() === 'script') sawScript = true;
      return result;
    }
    const result = rewriteTag(token, options);
    if (!injected && !sawScript && /^<head\b/i.test(token)) {
      injected = true;
      return result + injection;
    }
    return result;
  });
  if (injected) return rewritten;
  // Keep a leading doctype in its original position to preserve standards mode.
  const doctype = rewritten.match(/^\s*<!doctype[^>]*>/i)?.[0] ?? '';
  return doctype + injection + rewritten.slice(doctype.length);
}
