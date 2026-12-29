/**
 * A report's own filter means what the same filter means on the Devices list
 * (#15370): the shared case table is asked of the list's SQL (`applyOperator`)
 * on real Postgres and of the report evaluator, over the same rows. Where they
 * differ, the SQL is right.
 *
 * `buildGroupSQL` knows only device fields, so groups are joined here; AND and
 * OR themselves are proven in evaluate.test.ts. The cases on `issues`, a list
 * of texts, have no SQL and are left out.
 */
import './setup';
import { getTestDb } from './setup';
import { and, or, sql, type SQL } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { REPORT_ROW_FIELDS, REPORT_SELECTION_TYPES } from '@breeze/shared';
import type { FilterConditionGroup, FilterFieldType, FilterOperator, FilterValue } from '@breeze/shared';
import {
  REPORT_FILTER_CASES, REPORT_FILTER_WINDOW_CASES, reportFilterCaseRows,
} from '@breeze/shared/testing/reportFilterCases';
import { sqlValue } from '../../db/sqlValues';
import { applyOperator } from '../../services/filterEngine';
import { compileReportFilter } from '../../services/reportSelection/evaluate';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Tx = Parameters<Parameters<ReturnType<typeof getTestDb>['transaction']>[0]>[0];

/** The column type each field type has in the tables the reports read. */
const COLUMN_TYPES: Partial<Record<FilterFieldType, string>> = {
  string: 'text', enum: 'text', number: 'double precision', boolean: 'boolean', date: 'date', datetime: 'timestamp',
};

/** One transaction with a UTC session: `NOW()` is the same instant in every statement, and `now` is that instant. */
const inUtc = (run: (tx: Tx, now: Date) => Promise<void>) => getTestDb().transaction(async (tx) => {
  await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
  const [clock] = await tx.execute<{ now: string }>(sql`SELECT to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`);
  await run(tx, new Date(clock!.now));
});

const groupSql = (group: FilterConditionGroup): SQL => {
  const parts = group.conditions.map((entry) => ('conditions' in entry
    ? groupSql(entry)
    : applyOperator(sql.identifier(entry.field) as unknown as SQL, entry.operator, entry.value)));
  return (group.operator === 'AND' ? and(...parts) : or(...parts))!;
};

describe('a report filter and the Devices list', () => {
  runDb('the Devices list\'s SQL and the report evaluator give the same rows for every case', async () => {
    await inUtc(async (tx, now) => {
      let compared = 0;
      for (const type of REPORT_SELECTION_TYPES) {
        const fields = REPORT_ROW_FIELDS[type].filter((field) => COLUMN_TYPES[field.type]);
        const rows = reportFilterCaseRows(type, now);
        const table = sql.identifier(`report_parity_${type}`);
        const columns = fields.map((field) => sql`${sql.identifier(field.key)} ${sql.raw(COLUMN_TYPES[field.type]!)}`);
        await tx.execute(sql`CREATE TEMP TABLE ${table} (row_order integer, row_key text, ${sql.join(columns, sql`, `)}) ON COMMIT DROP`);
        for (const [order, { key, row }] of rows.entries()) {
          const values = [order, key, ...fields.map((field) => row[field.key])].map((value) => sqlValue(value));
          await tx.execute(sql`INSERT INTO ${table} VALUES (${sql.join(values, sql`, `)})`);
        }
        for (const c of REPORT_FILTER_CASES.filter((candidate) => candidate.sql && candidate.type === type)) {
          const found = await tx.execute<{ row_key: string }>(sql`SELECT row_key FROM ${table} WHERE ${groupSql(c.filter)} ORDER BY row_order`);
          const matches = compileReportFilter(c.filter, REPORT_ROW_FIELDS[type], now);
          const fromSql = found.map((row) => row.row_key);
          expect(rows.filter(({ row }) => matches(row)).map(({ key }) => key), `evaluator, ${type}: ${c.name}`).toEqual(fromSql);
          expect(fromSql, `case table, ${type}: ${c.name}`).toEqual(c.expect);
          compared += 1;
        }
      }
      expect(compared).toBe(REPORT_FILTER_CASES.filter((c) => c.sql).length);
      expect(compared).toBeGreaterThan(50);
    });
  });

  runDb('a month before the 31st, a leap day: a window starts where Postgres starts it', async () => {
    await inUtc(async (tx) => {
      for (const w of REPORT_FILTER_WINDOW_CASES) {
        const [row] = await tx.execute<{ start: string }>(sql`
          SELECT to_char(${w.now}::timestamp - ${w.amount}::integer * ${`1 ${w.unit}`}::interval, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS start`);
        expect(row!.start, w.name).toBe(w.start);
        const within = compileReportFilter(
          { operator: 'AND', conditions: [{ field: 'triggeredAt', operator: 'withinLast', value: { amount: w.amount, unit: w.unit } }] },
          REPORT_ROW_FIELDS.alert_summary,
          new Date(w.now),
        );
        const alert = reportFilterCaseRows('alert_summary', new Date(w.now))[0]!.row;
        const start = new Date(row!.start);
        expect([start.getTime() - 1, start.getTime()].map((ms) => within({ ...alert, triggeredAt: new Date(ms) })), w.name).toEqual([false, true]);
      }
    });
  });

  // `ILIKE` folds letter by letter; a language's own lower case reads some letters by their place.
  runDb('letters of other scripts fold as in Postgres', async () => {
    const pairs: [value: string, text: string][] = [
      ['ΟΔΟΣ', 'οδοσ'], ['İ', 'istanbul'], ['i', 'İstanbul'], ['ΟΔΟΣ', 'οδος'], ['σ', 'ΣΑΣ'], ['ß', 'STRASSE'], ['STRASSE', 'straße'], ['ẞ', 'straße'],
      ['éCOLE', 'École'], ['ecole', 'École'], ['E\u0301', '\u00e9'], ['ŁÓDŹ', 'łódź'], ['СЕРВЕР', 'сервер'], ['ﬁ', 'fi'], ['ＡＢＣ', 'ａｂｃ'], ['𐐀', '𐐨'],
    ];
    const operators: FilterOperator[] = ['contains', 'notContains', 'startsWith', 'endsWith', 'equals'];
    await inUtc(async (tx, now) => {
      const alert = reportFilterCaseRows('alert_summary', now)[0]!.row;
      for (const [value, text] of pairs) {
        for (const operator of operators) {
          const [row] = await tx.execute<{ match: boolean }>(sql`SELECT ${applyOperator(sql`${text}::text`, operator, value as FilterValue)} AS match`);
          const matches = compileReportFilter({ operator: 'AND', conditions: [{ field: 'title', operator, value }] }, REPORT_ROW_FIELDS.alert_summary, now);
          expect(matches({ ...alert, title: text }), `${text} ${operator} ${value}`).toBe(row!.match);
        }
      }
    });
  });
});
