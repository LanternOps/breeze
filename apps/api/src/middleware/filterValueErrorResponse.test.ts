import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { filterValueErrorResponse } from './filterValueErrorResponse';
import { FilterValueError } from '../services/filterEngine';
import { GroupEvaluationError } from '../services/groupMembership';

const MESSAGE = 'siteId equals takes an id; "" is not one';

function app(err: () => unknown) {
  const a = new Hono();
  a.get('/api/v1/groups/:id/admissions', () => { throw err(); });
  a.onError((error, c) => filterValueErrorResponse(error, c) ?? c.json({ error: 'Internal Server Error' }, 500));
  return a;
}

describe('filterValueErrorResponse (#14387)', () => {
  it.each([
    ['thrown by the engine', () => new FilterValueError(MESSAGE)],
    ['wrapped by a group evaluation', () => new GroupEvaluationError('g', 'engine_error', new FilterValueError(MESSAGE))],
    ['wrapped twice', () => new Error('outer', { cause: new GroupEvaluationError('g', 'engine_error', new FilterValueError(MESSAGE)) })],
  ])('answers a value its column cannot read, %s, with a 400 naming the field', async (_label, err) => {
    const res = await app(err).request('/api/v1/groups/x/admissions');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid filter conditions', details: [MESSAGE] });
  });

  it.each([
    ['another error', () => new Error('relation does not exist')],
    ['a group evaluation with another cause', () => new GroupEvaluationError('g', 'engine_error', new Error('boom'))],
    ['a cause chain that loops', () => { const e = new Error('a') as Error & { cause?: unknown }; e.cause = e; return e; }],
  ])('leaves %s to the next handler', async (_label, err) => {
    expect((await app(err).request('/api/v1/groups/x/admissions')).status).toBe(500);
  });
});
