import { describe, expect, it } from 'vitest';
import { MIB_LIMITS, MibError, parseMib, resolveModule, type MibModule } from './parser';

const mib = (body: string, name = 'TEST-MIB') => `${name} DEFINITIONS ::= BEGIN\n${body}\nEND\n`;

function resolve(text: string, others: MibModule[] = []) {
  const [module] = parseMib(text);
  const all = new Map([...others, module!].map((m) => [m.name, m]));
  return resolveModule(module!, (n) => all.get(n));
}

function failure(run: () => unknown): MibError {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(MibError);
    return err as MibError;
  }
  throw new Error('expected a MibError');
}

const TABLE = mib(`
  IMPORTS OBJECT-TYPE, enterprises FROM SNMPv2-SMI DisplayString FROM SNMPv2-TC;
  Name ::= TEXTUAL-CONVENTION STATUS current DESCRIPTION "a name" SYNTAX OCTET STRING (SIZE (0..32))
  root OBJECT IDENTIFIER ::= { enterprises 99999 }
  serial OBJECT-TYPE SYNTAX Name MAX-ACCESS read-only STATUS current
    DESCRIPTION "Serial -- not a comment
                 number" ::= { root 1 }
  portTable OBJECT-TYPE SYNTAX SEQUENCE OF PortEntry MAX-ACCESS not-accessible STATUS current ::= { root 2 }
  portEntry OBJECT-TYPE SYNTAX PortEntry MAX-ACCESS not-accessible STATUS current INDEX { portIndex } ::= { portTable 1 }
  PortEntry ::= SEQUENCE { portIndex INTEGER }
  portIndex OBJECT-TYPE SYNTAX INTEGER { up(1), down(2) } MAX-ACCESS read-only STATUS current ::= { portEntry 1 }
`);
const SMI = parseMib(mib('x OBJECT IDENTIFIER ::= { iso 3 }', 'SNMPv2-SMI'))[0]!;
const TC = parseMib(mib('DisplayString ::= OCTET STRING', 'SNMPv2-TC'))[0]!;

describe('parseMib and resolveModule', () => {
  it('numbers objects and works out their kind and base type', () => {
    const objects = resolve(TABLE, [SMI, TC]);
    expect(objects.map((o) => [o.name, o.oid, o.kind])).toEqual([
      ['root', '1.3.6.1.4.1.99999', 'node'],
      ['serial', '1.3.6.1.4.1.99999.1', 'scalar'],
      ['portTable', '1.3.6.1.4.1.99999.2', 'table'],
      ['portEntry', '1.3.6.1.4.1.99999.2.1', 'row'],
      ['portIndex', '1.3.6.1.4.1.99999.2.1.1', 'column'],
    ]);
    expect(objects[1]).toMatchObject({ baseType: 'OCTET STRING', description: 'Serial -- not a comment number' });
  });

  it('keeps every object when a file reuses a name', () => {
    const objects = resolve(mib('a OBJECT IDENTIFIER ::= { iso 1 }\na OBJECT IDENTIFIER ::= { iso 2 }'));
    expect(objects.map((o) => o.oid)).toEqual(['1.1', '1.2']);
  });

  it('names every missing module', () => {
    const error = failure(() => resolve(mib('IMPORTS a FROM B-MIB c FROM A-MIB; x OBJECT IDENTIFIER ::= { a 1 }')));
    expect(error).toMatchObject({ code: 'missing-imports', missing: ['A-MIB', 'B-MIB'] });
  });

  it('does not ask for a module that only supplies a macro', () => {
    expect(resolve(mib('IMPORTS OBJECT-TYPE FROM RFC1212; x OBJECT IDENTIFIER ::= { iso 1 }'))).toHaveLength(1);
  });

  it('reports a cycle', () => {
    expect(failure(() => resolve(mib('a OBJECT IDENTIFIER ::= { b 1 }\nb OBJECT IDENTIFIER ::= { a 1 }'))).code).toBe('cycle');
  });

  it.each([
    ['plain text', 'hello, this is not a MIB', 'not-mib'],
    ['an unterminated string', mib('x OBJECT-TYPE DESCRIPTION "oops ::= { iso 1 }'), 'syntax'],
    ['a truncated file', 'T DEFINITIONS ::= BEGIN x OBJECT IDENTIFIER ::= { iso', 'syntax'],
    ['an undefined parent', mib('x OBJECT IDENTIFIER ::= { nowhere 1 }'), 'unresolved'],
  ])('rejects %s', (_label, text, code) => {
    expect(failure(() => resolve(text)).code).toBe(code);
  });

  it('enforces the size, object, depth and time limits', () => {
    const many = mib(Array.from({ length: 30 }, (_, i) => `a${i} OBJECT IDENTIFIER ::= { iso ${i} }`).join('\n'));
    expect(failure(() => parseMib(many, { ...MIB_LIMITS, maxBytes: 10 })).code).toBe('limit');
    expect(failure(() => parseMib(many, { ...MIB_LIMITS, maxObjects: 10 })).code).toBe('limit');
    const deep = mib(Array.from({ length: 200 }, (_, i) => `d${i + 1} OBJECT IDENTIFIER ::= { ${i ? `d${i}` : 'iso'} 1 }`).join('\n'));
    expect(failure(() => resolve(deep)).code).toBe('limit');
    const huge = mib('x OBJECT IDENTIFIER ::= { iso 1 }\n'.repeat(20_000));
    expect(failure(() => parseMib(huge, { ...MIB_LIMITS, maxMillis: -1 })).code).toBe('limit');
  });

  it('handles 20,000 objects quickly', () => {
    const text = mib(Array.from({ length: 20_000 }, (_, i) => `a${i} OBJECT IDENTIFIER ::= { iso ${i} }`).join('\n'));
    const started = Date.now();
    expect(resolve(text)).toHaveLength(20_000);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
