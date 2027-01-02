import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition } from '@breeze/shared';
import { ownConditions } from './filterGroup';
import { CLOSED, Host, IMPORTED, OPEN, PRINTER, and, newSeen, or } from './testHost';
import type { FilterBarProps, FilterBarState } from './types';

// A condition the list starts with (#13119, #15677): drawn as a chip, not counted as a filter of the person's.

const STARTS = 'The list starts with this filter.';
const get = (id: string) => screen.getByTestId(`bar-${id}`);
const query = (id: string) => screen.queryByTestId(`bar-${id}`);
const show = (initial: Partial<FilterBarState>, props: Partial<FilterBarProps> = {}) => {
  const seen = newSeen();
  render(<Host seen={seen} initial={initial} impliedConditions={[OPEN]} {...props} />);
  return seen;
};
const narrowWindow = () => vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width'), media: q, addEventListener() {}, removeEventListener() {} }));
afterEach(() => vi.unstubAllGlobals());

describe('alone', () => {
  it('has its chip, and nothing to clear', () => {
    show({ filter: and(OPEN) });
    expect(get('chip-stage')).toHaveTextContent('Stage is Open');
    expect(query('clear')).toBeNull();
  });

  it('is not counted on a phone', () => {
    narrowWindow();
    show({ filter: and(OPEN) });
    expect(get('filters')).toHaveTextContent(/^Filters$/);
  });

  it('says what it is, to the eye and to a screen reader', () => {
    show({ filter: and(OPEN) });
    expect(get('chip-stage')).toHaveAccessibleDescription(STARTS);
    expect(get('chip-stage').parentElement).toHaveAttribute('title', STARTS);
    expect(get('chip-stage').parentElement).toHaveClass('bg-muted');
  });

  it('keeps the reason beside it when the page refuses it', () => {
    show({ filter: and(OPEN) }, { supports: () => ({ ok: false, unsupported: [{ path: [0], reason: 'Not here' }] }) });
    expect(get('chip-stage')).toHaveAccessibleDescription(`Not here ${STARTS}`);
  });

  it('can be changed and taken out', async () => {
    const seen = show({ filter: and(OPEN) });
    await userEvent.click(get('chip-stage-remove'));
    expect(seen.filter).toBeNull();
  });
});

describe('beside others', () => {
  it('counts the others only', () => {
    narrowWindow();
    show({ filter: and(OPEN, PRINTER) });
    expect(get('filters')).toHaveTextContent('Filters (1 active)');
    expect(get('clear')).toBeInTheDocument();
    expect(get('chip-subject')).not.toHaveAccessibleDescription();
  });

  it('a search can be cleared', () => {
    show({ filter: and(OPEN), search: 'ink' });
    expect(get('clear')).toBeInTheDocument();
  });
});

it('changed to another value it is a filter of the person', () => {
  narrowWindow();
  show({ filter: and(CLOSED) });
  expect(get('filters')).toHaveTextContent('Filters (1 active)');
  expect(get('clear')).toBeInTheDocument();
  expect(get('chip-stage')).not.toHaveAccessibleDescription();
});

it('a list that gives none counts every condition', () => {
  narrowWindow();
  show({ filter: and(OPEN) }, { impliedConditions: undefined });
  expect(get('filters')).toHaveTextContent('Filters (1 active)');
  expect(get('clear')).toBeInTheDocument();
  expect(get('chip-stage')).not.toHaveAccessibleDescription();
});

describe('ownConditions', () => {
  const EITHER: FilterCondition = { field: 'stage', operator: 'in', value: ['open', 'closed'] };
  it.each([
    ['no filter', null, []],
    ['the condition itself', and(EITHER), []],
    ['its values in another order', and({ ...EITHER, value: ['closed', 'open'] }), []],
    ['fewer values', and({ ...EITHER, value: ['open'] }), [{ ...EITHER, value: ['open'] }]],
    ['another operator', and({ ...EITHER, operator: 'notIn' }), [{ ...EITHER, operator: 'notIn' }]],
    ['one of an "any of"', or(EITHER, IMPORTED), [EITHER, IMPORTED]],
    ['inside a group', and(and(EITHER)), [and(EITHER)]],
  ])('%s', (_name, filter, own) => {
    expect(ownConditions(filter, [EITHER])).toEqual(own);
  });
});
