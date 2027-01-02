// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { changedFields, htmlAsText, mergeSaved, openConflicts, startDraft, type SameField } from './trustDraft';

interface V { a: string; b: string }
const same: SameField<V> = (k, x, y) => x[k].trim() === y[k].trim();
const typed = (values: Partial<V>, base: V = { a: 'a', b: 'b' }) => ({ ...startDraft(base, 3), values: { ...base, ...values } });

describe('mergeSaved', () => {
  it('takes over what only the other side changed and keeps what only the person changed', () => {
    const d = mergeSaved(typed({ a: 'mine' }), { a: 'a', b: 'theirs' }, 4, same);
    expect(d).toMatchObject({ revision: 4, values: { a: 'mine', b: 'theirs' }, conflicts: [], takenOver: ['b'] });
    expect(changedFields(d, same)).toEqual(['a']);
  });
  it('a field both changed is a conflict, and stays one over a later merge that brings nothing new', () => {
    const once = mergeSaved(typed({ a: 'mine' }), { a: 'theirs', b: 'b' }, 4, same);
    expect(openConflicts(once, same)).toEqual(['a']);
    expect(once.values.a).toBe('mine');
    expect(openConflicts(mergeSaved(once, { a: 'theirs', b: 'b' }, 5, same), same)).toEqual(['a']);
  });
  it('both changed it to the same value: no question', () => {
    expect(openConflicts(mergeSaved(typed({ a: 'same' }), { a: 'same', b: 'b' }, 4, same), same)).toEqual([]);
  });
  it('ignores an answer of an older revision', () => {
    const d = typed({ a: 'mine' });
    expect(mergeSaved(d, { a: 'old', b: 'old' }, 2, same)).toBe(d);
  });
  it('the answer to the own save takes the stored form, but not over text typed since', () => {
    expect(mergeSaved(typed({ a: 'mine ' }), { a: 'mine', b: 'b' }, 4, same, { a: 'mine ' }).values.a).toBe('mine');
    const d = mergeSaved(typed({ a: 'mine, longer' }), { a: 'mine', b: 'b' }, 4, same, { a: 'mine' });
    expect(d.values.a).toBe('mine, longer');
    expect(openConflicts(d, same)).toEqual([]);
    expect(changedFields(d, same)).toEqual(['a']);
  });
});

it('htmlAsText keeps the words and the line breaks, never the markup', () => {
  expect(htmlAsText('<p>One</p><p>Two <b>three</b></p>')).toBe('One\nTwo three');
});
