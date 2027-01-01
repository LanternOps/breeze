// Reads the parts of an SMIv1/SMIv2 MIB that an SNMP template needs (#16109).
// Uploaded files are untrusted: every loop moves forward, and size, object count,
// OID depth and time are bounded.

export const MIB_LIMITS = {
  maxBytes: 16 * 1024 * 1024,
  maxObjects: 50_000,
  maxDepth: 128,
  maxDescription: 4_000,
  maxMillis: 5_000,
};
export type MibLimits = typeof MIB_LIMITS;

export type MibErrorCode = 'not-mib' | 'syntax' | 'limit' | 'missing-imports' | 'unresolved' | 'cycle';

export class MibError extends Error {
  constructor(readonly code: MibErrorCode, message: string, readonly missing: string[] = []) {
    super(message);
    this.name = 'MibError';
  }
}

type Token = { kind: 'id' | 'num' | 'str' | 'sym'; value: string; line: number };
type OidPart = { name?: string; num?: number };

export interface MibDefinition {
  name: string;
  /** undefined for type definitions */
  oid?: OidPart[];
  macro?: string;
  syntax?: string;
  access?: string;
  status?: string;
  description?: string;
  isRow?: boolean;
}

export interface MibModule {
  name: string;
  /** symbol -> module it is imported from */
  imports: Map<string, string>;
  /** first definition of each name, used to look up parents */
  definitions: Map<string, MibDefinition>;
  /** every definition in file order: some vendor files reuse a name */
  all: MibDefinition[];
  types: Map<string, string>;
}

export interface MibObject {
  name: string;
  oid: string;
  kind: 'scalar' | 'column' | 'table' | 'row' | 'node';
  syntax?: string;
  baseType?: string;
  access?: string;
  status?: string;
  description?: string;
}

function tokenize(text: string, deadline: number): Token[] {
  const tokens: Token[] = [];
  const pattern = /(\r?\n|\r)|([ \t\f\v\x00\x1a]+)|(--[^\r\n]*)|("[^"]*")|('[^'\r\n]*'[hHbB])|([A-Za-z][A-Za-z0-9_-]*)|(-?\d+)|(::=|\.\.|[{}()[\],;.|:<>=*+/!@&^#$%?`~\\'-])|(")|([\s\S])/g;
  let line = 1;
  let match: RegExpExecArray | null;
  let seen = 0;
  while ((match = pattern.exec(text)) !== null) {
    if ((++seen & 0xffff) === 0) checkDeadline(deadline);
    const [, newline, space, comment, str, binary, id, num, sym, openQuote] = match;
    if (newline) line++;
    else if (space || comment) continue;
    else if (str) {
      tokens.push({ kind: 'str', value: str.slice(1, -1), line });
      line += str.split('\n').length - 1;
    } else if (binary) tokens.push({ kind: 'num', value: binary, line });
    else if (id) tokens.push({ kind: 'id', value: id, line });
    else if (num) tokens.push({ kind: 'num', value: num, line });
    else if (sym) tokens.push({ kind: 'sym', value: sym, line });
    else if (openQuote) throw new MibError('syntax', `Unterminated string starting on line ${line}`);
    // Any other byte (stray non-ASCII outside strings and comments) is ignored.
  }
  return tokens;
}

function checkDeadline(deadline: number): void {
  if (Date.now() > deadline) throw new MibError('limit', 'Parsing took too long');
}

const OPEN: Record<string, string> = { '{': '}', '(': ')', '[': ']' };

class Reader {
  pos = 0;
  constructor(readonly tokens: Token[]) {}
  peek(ahead = 0): string | undefined {
    const token = this.tokens[this.pos + ahead];
    return token && token.kind !== 'str' ? token.value : undefined;
  }
  next(): Token {
    const token = this.tokens[this.pos++];
    if (!token) throw new MibError('syntax', 'The file ends in the middle of a definition');
    return token;
  }
  expect(value: string): void {
    const token = this.next();
    if (token.value !== value) {
      throw new MibError('syntax', `Expected "${value}" on line ${token.line}, found "${token.value.slice(0, 40)}"`);
    }
  }
  /** Skips a bracketed group, including nested ones. The current token must open it. */
  skipGroup(): void {
    const stack: string[] = [OPEN[this.next().value]!];
    while (stack.length > 0) {
      const token = this.next();
      if (token.kind !== 'sym') continue;
      if (OPEN[token.value]) stack.push(OPEN[token.value]!);
      else if (token.value === stack[stack.length - 1]) stack.pop();
    }
  }
  skipPast(value: string): void {
    while (this.next().value !== value) { /* forward only */ }
  }
}

const VALUE_MACROS = new Set([
  'OBJECT-TYPE', 'MODULE-IDENTITY', 'OBJECT-IDENTITY', 'NOTIFICATION-TYPE', 'OBJECT-GROUP',
  'NOTIFICATION-GROUP', 'MODULE-COMPLIANCE', 'AGENT-CAPABILITIES', 'TRAP-TYPE',
]);

function readType(reader: Reader): string {
  if (reader.peek() === '[') reader.skipGroup();
  if (reader.peek() === 'IMPLICIT' || reader.peek() === 'EXPLICIT') reader.next();
  let name = reader.next().value;
  if (name === 'SEQUENCE' && reader.peek() === 'OF') {
    reader.next();
    return `SEQUENCE OF ${reader.next().value}`;
  }
  if ((name === 'OBJECT' && reader.peek() === 'IDENTIFIER') || ((name === 'OCTET' || name === 'BIT') && reader.peek() === 'STRING')) {
    name = `${name} ${reader.next().value}`;
  }
  while (reader.peek() === '{' || reader.peek() === '(') reader.skipGroup();
  return name;
}

function readOidValue(reader: Reader): OidPart[] {
  reader.expect('{');
  const parts: OidPart[] = [];
  for (;;) {
    const token = reader.next();
    if (token.value === '}') break;
    if (token.kind === 'num') parts.push({ num: Number(token.value) });
    else if (token.kind === 'id') {
      const part: OidPart = { name: token.value };
      if (reader.peek() === '.') { // Module.symbol
        reader.next();
        part.name = reader.next().value;
      }
      if (reader.peek() === '(') {
        reader.next();
        part.num = Number(reader.next().value);
        reader.expect(')');
      }
      parts.push(part);
    } else if (token.value !== ',') {
      throw new MibError('syntax', `Bad object identifier on line ${token.line}`);
    }
    if (parts.length > MIB_LIMITS.maxDepth) throw new MibError('limit', 'Object identifier is too deep');
  }
  if (parts.length === 0) throw new MibError('syntax', 'Empty object identifier');
  return parts;
}

function readImports(reader: Reader, imports: Map<string, string>): void {
  let pending: string[] = [];
  for (;;) {
    const token = reader.next();
    if (token.value === ';') return;
    if (token.value === 'FROM') {
      const from = reader.next().value;
      for (const symbol of pending) imports.set(symbol, from);
      pending = [];
      if (reader.peek() === '{') reader.skipGroup();
    } else if (token.kind === 'id') pending.push(token.value);
  }
}

function readMacroDefinition(reader: Reader, name: string, macro: string, limits: MibLimits): MibDefinition | null {
  const definition: MibDefinition = { name, macro };
  for (;;) {
    const word = reader.peek();
    if (word === '::=') break;
    if (word === '{' || word === '(') {
      reader.skipGroup();
      continue;
    }
    const token = reader.next();
    if (token.kind !== 'id') continue;
    if (token.value === 'SYNTAX' && !definition.syntax) definition.syntax = readType(reader);
    else if ((token.value === 'MAX-ACCESS' || token.value === 'ACCESS') && !definition.access) definition.access = reader.next().value;
    else if (token.value === 'STATUS' && !definition.status) definition.status = reader.next().value;
    else if (token.value === 'DESCRIPTION' && definition.description === undefined) {
      definition.description = reader.next().value.replace(/\s+/g, ' ').trim().slice(0, limits.maxDescription);
    } else if (token.value === 'INDEX' || token.value === 'AUGMENTS') definition.isRow = true;
  }
  reader.next(); // ::=
  if (reader.peek() !== '{') {
    reader.next(); // SMIv1 TRAP-TYPE numbers are not objects
    return null;
  }
  definition.oid = readOidValue(reader);
  return definition;
}

/** Parses every module in one file. Throws instead of returning a partial result. */
export function parseMib(text: string, limits: MibLimits = MIB_LIMITS): MibModule[] {
  if (text.length > limits.maxBytes) throw new MibError('limit', 'The file is too large');
  const deadline = Date.now() + limits.maxMillis;
  const reader = new Reader(tokenize(text, deadline));
  const modules: MibModule[] = [];
  let objectCount = 0;

  while (reader.pos < reader.tokens.length) {
    const name = reader.next();
    if (name.kind !== 'id') continue;
    if (reader.peek() === '{') reader.skipGroup();
    if (reader.peek() !== 'DEFINITIONS') continue;
    reader.skipPast('BEGIN');

    const module: MibModule = { name: name.value, imports: new Map(), definitions: new Map(), all: [], types: new Map() };
    let steps = 0;
    for (;;) {
      if ((++steps & 0x3ff) === 0) checkDeadline(deadline);
      const token = reader.next();
      if (token.kind !== 'id') continue;
      if (token.value === 'END') break;
      if (token.value === 'IMPORTS') { readImports(reader, module.imports); continue; }
      if (token.value === 'EXPORTS') { reader.skipPast(';'); continue; }

      const word = reader.peek();
      let definition: MibDefinition | null = null;
      if (word === 'MACRO') {
        reader.skipPast('END');
      } else if (word === 'OBJECT' && reader.peek(1) === 'IDENTIFIER' && reader.peek(2) === '::=') {
        reader.pos += 3;
        definition = { name: token.value, oid: readOidValue(reader) };
      } else if (word && VALUE_MACROS.has(word)) {
        reader.next();
        definition = readMacroDefinition(reader, token.value, word, limits);
      } else if (word === '::=') {
        reader.next();
        if (reader.peek() === 'TEXTUAL-CONVENTION') {
          reader.skipPast('SYNTAX');
        }
        module.types.set(token.value, readType(reader));
      }
      if (definition) {
        if (!module.definitions.has(definition.name)) module.definitions.set(definition.name, definition);
        module.all.push(definition);
        if (++objectCount > limits.maxObjects) throw new MibError('limit', 'Too many objects');
      }
    }
    modules.push(module);
  }

  if (modules.length === 0) throw new MibError('not-mib', 'No MIB module was found in this file');
  return modules;
}

const WELL_KNOWN: Record<string, number[]> = {
  ccitt: [0], iso: [1], 'joint-iso-ccitt': [2], zeroDotZero: [0, 0],
  org: [1, 3], dod: [1, 3, 6], internet: [1, 3, 6, 1], directory: [1, 3, 6, 1, 1],
  mgmt: [1, 3, 6, 1, 2], 'mib-2': [1, 3, 6, 1, 2, 1], transmission: [1, 3, 6, 1, 2, 1, 10],
  experimental: [1, 3, 6, 1, 3], private: [1, 3, 6, 1, 4], enterprises: [1, 3, 6, 1, 4, 1],
  security: [1, 3, 6, 1, 5], snmpV2: [1, 3, 6, 1, 6], snmpDomains: [1, 3, 6, 1, 6, 1],
  snmpProxys: [1, 3, 6, 1, 6, 2], snmpModules: [1, 3, 6, 1, 6, 3],
};

export type ModuleLookup = (name: string) => MibModule | undefined;

/** Finds the module that defines `symbol`, following re-exports. */
function find<T>(
  start: MibModule, symbol: string, lookup: ModuleLookup, pick: (m: MibModule) => T | undefined,
): { module: MibModule; value: T } | { missing: string } | null {
  let module = start;
  const seen = new Set<MibModule>();
  while (!seen.has(module)) {
    seen.add(module);
    const value = pick(module);
    if (value !== undefined) return { module, value };
    const from = module.imports.get(symbol);
    if (!from) return null;
    const next = lookup(from);
    if (!next) return { missing: from };
    module = next;
  }
  return null;
}

/** Turns one module's definitions into numbered objects. */
export function resolveModule(
  module: MibModule, lookup: ModuleLookup, limits: MibLimits = MIB_LIMITS,
): MibObject[] {
  const deadline = Date.now() + limits.maxMillis;
  const missing = new Set<string>();
  // A macro name needs no module: this parser knows the macros itself.
  for (const [symbol, from] of module.imports) {
    if (!VALUE_MACROS.has(symbol) && symbol !== 'TEXTUAL-CONVENTION' && !lookup(from)) missing.add(from);
  }
  if (missing.size > 0) {
    const list = [...missing].sort();
    throw new MibError('missing-imports', `Upload these MIBs as well: ${list.join(', ')}`, list);
  }

  type Ref = { module: MibModule; definition: MibDefinition };
  const oids = new Map<MibDefinition, number[]>();
  const parents = new Map<MibDefinition, MibDefinition>();

  /** The definition or fixed OID that the first part of an OID value names. */
  function base(ref: Ref): Ref | number[] {
    const first = ref.definition.oid![0]!;
    if (first.name === undefined) return [first.num!];
    const found = find(ref.module, first.name, lookup, (m) => {
      const d = m.definitions.get(first.name!);
      return d === ref.definition ? undefined : d;
    });
    if (found && 'value' in found) return { module: found.module, definition: found.value };
    if (WELL_KNOWN[first.name]) return WELL_KNOWN[first.name]!;
    if (first.num !== undefined) return [first.num];
    if (found && 'missing' in found) {
      throw new MibError('missing-imports', `Upload this MIB as well: ${found.missing}`, [found.missing]);
    }
    throw new MibError('unresolved', `${module.name}: "${first.name}" is used but never defined`);
  }

  function oidOf(start: Ref): number[] {
    const chain: Ref[] = [];
    const visiting = new Set<MibDefinition>();
    let current = start;
    let prefix: number[];
    for (;;) {
      const known = oids.get(current.definition);
      if (known) { prefix = known; break; }
      if (visiting.has(current.definition)) {
        throw new MibError('cycle', `${module.name}: "${current.definition.name}" is its own parent`);
      }
      visiting.add(current.definition);
      chain.push(current);
      if (chain.length > limits.maxDepth) throw new MibError('limit', 'Object identifier is too deep');
      const next = base(current);
      if (Array.isArray(next)) { prefix = next; break; }
      parents.set(current.definition, next.definition);
      current = next;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const { definition } = chain[i]!;
      const rest = definition.oid!.slice(1).map((part) => {
        if (part.num === undefined) {
          throw new MibError('unresolved', `${module.name}: "${definition.name}" has an unnumbered part`);
        }
        return part.num;
      });
      prefix = prefix.concat(rest);
      if (prefix.length > limits.maxDepth) throw new MibError('limit', 'Object identifier is too deep');
      oids.set(definition, prefix);
    }
    return prefix;
  }

  function baseType(syntax: string): string {
    let from = module;
    let name = syntax;
    for (let i = 0; i < 16; i++) {
      const found = find(from, name, lookup, (m) => m.types.get(name));
      if (!found || !('value' in found) || found.value === name) return name;
      from = found.module;
      name = found.value;
    }
    return name;
  }

  const objects: MibObject[] = [];
  let count = 0;
  for (const definition of module.all) {
    if ((++count & 0xff) === 0) checkDeadline(deadline);
    const oid = oidOf({ module, definition });
    const parent = parents.get(definition);
    let kind: MibObject['kind'] = 'node';
    if (definition.macro === 'OBJECT-TYPE') {
      if (definition.syntax?.startsWith('SEQUENCE OF ')) kind = 'table';
      else if (definition.isRow) kind = 'row';
      else kind = parent?.isRow ? 'column' : 'scalar';
    }
    objects.push({
      name: definition.name,
      oid: oid.join('.'),
      kind,
      syntax: definition.syntax,
      baseType: definition.syntax ? baseType(definition.syntax) : undefined,
      access: definition.access,
      status: definition.status,
      description: definition.description,
    });
  }
  return objects;
}
