import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { apiKeys } from '../db/schema';
import { chosenOrder, listSortParams, textOrder } from './listSort';

const text = (order: ReturnType<typeof chosenOrder>) => order.map((part) => new PgDialect().sqlToQuery(sql`${part}`).sql);
const columns = { name: textOrder(apiKeys.name), createdAt: apiKeys.createdAt };

describe('listSort', () => {
  const schema = z.object(listSortParams(['name', 'createdAt']));

  it('takes the names of the route and the two directions, and nothing else', () => {
    expect(schema.parse({})).toEqual({});
    expect(schema.parse({ sort: 'name', order: 'desc' })).toEqual({ sort: 'name', order: 'desc' });
    expect(schema.safeParse({ sort: 'keyHash' }).success).toBe(false);
    expect(schema.safeParse({ sort: 'name', order: 'down' }).success).toBe(false);
  });

  it('adds nothing to the order of a list without a choice', () => {
    expect(chosenOrder(columns, {})).toEqual([]);
    expect(chosenOrder(columns, { order: 'desc' })).toEqual([]);
  });

  it('puts empty values last in both directions and sorts text without regard to case', () => {
    expect(text(chosenOrder(columns, { sort: 'name' }))).toEqual([`NULLIF(lower("api_keys"."name"), '') ASC NULLS LAST`]);
    expect(text(chosenOrder(columns, { sort: 'createdAt', order: 'desc' }))).toEqual(['"api_keys"."created_at" DESC NULLS LAST']);
  });
});
