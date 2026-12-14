import { describe, it, expect } from 'vitest';
import { deviceListQuerySchema, checkListFilterBounds } from './deviceList';

const base = { scope: {}, class: 'agent', page: 1, pageSize: 50 };
const leaf = (i = 0) => ({ field: 'hostname', operator: 'contains', value: `h${i}` });
const group = (conditions: unknown[]) => ({ operator: 'AND', conditions });
const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

function deep(depth: number): unknown {
  let node: unknown = group([leaf()]);
  for (let i = 1; i < depth; i++) node = group([node]);
  return node;
}

describe('deviceListQuerySchema', () => {
  it('accepts the minimal agent query', () => {
    expect(deviceListQuerySchema.safeParse(base).success).toBe(true);
  });
  it('accepts 20 leaf conditions and rejects 21 (nested leaves count)', () => {
    const ok = group(Array.from({ length: 20 }, (_, i) => leaf(i)));
    expect(deviceListQuerySchema.safeParse({ ...base, filter: ok }).success).toBe(true);
    const nested = group([...Array.from({ length: 10 }, (_, i) => leaf(i)), group(Array.from({ length: 11 }, (_, i) => leaf(i)))]);
    expect(deviceListQuerySchema.safeParse({ ...base, filter: nested }).success).toBe(false);
  });
  it('accepts depth 3 and rejects depth 4', () => {
    expect(deviceListQuerySchema.safeParse({ ...base, filter: deep(3) }).success).toBe(true);
    expect(deviceListQuerySchema.safeParse({ ...base, filter: deep(4) }).success).toBe(false);
  });
  it('trims search and requires 2..100 characters', () => {
    expect(deviceListQuerySchema.safeParse({ ...base, search: ' a ' }).success).toBe(false);
    const r = deviceListQuerySchema.safeParse({ ...base, search: ' ab ' });
    expect(r.success && r.data.search).toBe('ab');
    expect(deviceListQuerySchema.safeParse({ ...base, search: 'a'.repeat(101) }).success).toBe(false);
  });
  it('rejects pageSize 500 and page 0', () => {
    expect(deviceListQuerySchema.safeParse({ ...base, pageSize: 500 }).success).toBe(false);
    expect(deviceListQuerySchema.safeParse({ ...base, page: 0 }).success).toBe(false);
  });
  it('rejects unknown top-level and scope keys', () => {
    expect(deviceListQuerySchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
    expect(deviceListQuerySchema.safeParse({ ...base, scope: { nope: [] } }).success).toBe(false);
  });
  it('caps scope arrays at 100 ids', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => uuid(i));
    expect(deviceListQuerySchema.safeParse({ ...base, scope: { orgIds: ids(100) } }).success).toBe(true);
    expect(deviceListQuerySchema.safeParse({ ...base, scope: { orgIds: ids(101) } }).success).toBe(false);
  });
  it('accepts fields disks and warranty only', () => {
    expect(deviceListQuerySchema.safeParse({ ...base, fields: ['disks', 'warranty'] }).success).toBe(true);
    expect(deviceListQuerySchema.safeParse({ ...base, fields: ['software'] }).success).toBe(false);
  });
  it('caps an in operand at 500 values', () => {
    const f = (n: number) => group([{ field: 'hostname', operator: 'in', value: Array.from({ length: n }, (_, i) => `h${i}`) }]);
    expect(deviceListQuerySchema.safeParse({ ...base, filter: f(500) }).success).toBe(true);
    expect(deviceListQuerySchema.safeParse({ ...base, filter: f(501) }).success).toBe(false);
  });
  it('validates sort keys', () => {
    const s = (key: string) => deviceListQuerySchema.safeParse({ ...base, sort: { key, dir: 'asc' } }).success;
    expect(s('hostname')).toBe(true);
    expect(s('custom.my_field')).toBe(true);
    expect(s('software.app.version')).toBe(true);
    expect(s('software.version')).toBe(false);
    expect(s('nope')).toBe(false);
    expect(s('attention')).toBe(false);
  });
  it('rejects 4 includes and accepts 3', () => {
    const inc = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `p${i}` }));
    expect(deviceListQuerySchema.safeParse({ ...base, include: inc(3) }).success).toBe(true);
    expect(deviceListQuerySchema.safeParse({ ...base, include: inc(4) }).success).toBe(false);
  });
  it('fails on a 10,000-deep filter without throwing', () => {
    const payload = { ...base, filter: deep(10000) };
    let r: ReturnType<typeof deviceListQuerySchema.safeParse> | undefined;
    expect(() => { r = deviceListQuerySchema.safeParse(payload); }).not.toThrow();
    expect(r?.success).toBe(false);
  });
});

describe('checkListFilterBounds', () => {
  it('stops at depth 4 without recursing further', () => {
    const issue = checkListFilterBounds(deep(10000));
    expect(issue?.kind).toBe('depth');
    expect(issue?.path.length).toBeLessThanOrEqual(8);
  });
  it('returns null for an in-bounds filter and for non-objects', () => {
    expect(checkListFilterBounds(deep(3))).toBeNull();
    expect(checkListFilterBounds(undefined)).toBeNull();
    expect(checkListFilterBounds('x')).toBeNull();
  });
  it('reports conditions and values kinds', () => {
    expect(checkListFilterBounds(group(Array.from({ length: 21 }, (_, i) => leaf(i))))?.kind).toBe('conditions');
    expect(checkListFilterBounds(group([{ field: 'a', operator: 'in', value: new Array(501).fill('x') }]))?.kind).toBe('values');
  });
});
