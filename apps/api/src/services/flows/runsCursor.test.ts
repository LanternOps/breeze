import { describe, expect, it } from 'vitest';
import { decodeFlowRunsCursor, encodeFlowRunsCursor } from './runsCursor';

const ID = '88888888-8888-4888-8888-888888888888';
const KEY = '2026-10-20T02:00:00.123456Z';
const token = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

describe('flow runs cursor', () => {
  it('keeps the microseconds, and whether the run itself is included', () => {
    expect(decodeFlowRunsCursor(encodeFlowRunsCursor({ t: KEY, id: ID }))).toEqual({ v: 1, t: KEY, id: ID, from: false });
    expect(decodeFlowRunsCursor(encodeFlowRunsCursor({ t: KEY, id: ID, from: true }))).toEqual({ v: 1, t: KEY, id: ID, from: true });
  });

  it.each([
    ['empty', ''],
    ['not base64url', 'a b+c/'],
    ['not JSON', Buffer.from('nope').toString('base64url')],
    ['null', token(null)],
    ['another version', token({ v: 2, t: KEY, id: ID })],
    ['a time without microseconds', token({ v: 1, t: '2026-10-20T02:00:00.123Z', id: ID })],
    ['a day that does not exist', token({ v: 1, t: '2026-02-31T02:00:00.123456Z', id: ID })],
    ['the year 0000', token({ v: 1, t: '0000-06-01T02:00:00.123456Z', id: ID })],
    ['an id that is no uuid', token({ v: 1, t: KEY, id: "x' or 1=1" })],
    ['a flag that is no boolean', token({ v: 1, t: KEY, id: ID, from: 'yes' })],
  ])('refuses %s', (_name, value) => {
    expect(decodeFlowRunsCursor(value)).toBeNull();
  });
});
