/**
 * The wildcard match in SQL equals `matchesRuleName`: the shared cases, and
 * generated names and rules, through both. The page status of a title reads
 * the SQL form, the findings the function.
 */
import './setup';

import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { RULE_NAME_CASES } from '../../services/softwareRuleNameCases.fixtures';
import { foldRuleName, matchesRuleName } from '../../services/softwareRuleNameMatch';
import { foldRuleNameSql, matchesWildcardSql, trimSql, wildcardLikeSql, wildcardRegexSql } from '../../services/softwareRuleNameMatchSql';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Pair = { rule: string; name: string; literal?: boolean };

/** The SQL answer of each pair, in order. */
async function inSql(pairs: readonly Pair[]): Promise<boolean[]> {
  const rows = await getTestDb().execute(sql`
    WITH pairs AS (
      SELECT ordinality AS at, p->>'name' AS name, p->>'rule' AS rule, COALESCE((p->>'literal')::boolean, false) AS literal
      FROM jsonb_array_elements(${JSON.stringify(pairs)}::jsonb) WITH ORDINALITY AS x(p, ordinality)
    ), folded AS (
      SELECT at, literal OR strpos(rule, '*') = 0 AS literal, ${foldRuleNameSql(sql`name`)} AS name, ${foldRuleNameSql(sql`rule`)} AS rule FROM pairs
    )
    SELECT CASE WHEN literal THEN name = rule
      ELSE ${matchesWildcardSql(sql`name`, wildcardLikeSql(sql`rule`), wildcardRegexSql(sql`rule`))} END AS matches
    FROM folded ORDER BY at`);
  return (rows as unknown as Array<{ matches: boolean }>).map((row) => row.matches);
}

describe('the rule name match in SQL', () => {
  runDb('gives the answer of each shared case', async () => {
    const answers = await inSql(RULE_NAME_CASES);
    expect(RULE_NAME_CASES.filter((c, i) => answers[i] !== c.matches)).toEqual([]);
  });

  runDb('equals matchesRuleName for generated rules and names', async () => {
    let state = 7;
    const next = (n: number) => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
      return (state >> 8) % n;
    };
    const parts = ['a', 'A', 'b', 'é', 'É', 'e\u0301', 'ß', 'σ', 'ς', '\u212a', 'k', '%', '_', '\\', '.', '[', ']', '^', '$', '+', '\n', '\u2028', ' ', '🔧'];
    const text = (max: number, stars: boolean) => Array.from({ length: next(max + 1) }, () => (stars && next(3) === 0 ? '*' : parts[next(parts.length)]!)).join('');
    const pairs = Array.from({ length: 20_000 }, () => {
      const rule = text(5, true);
      // Half of the names are made from the rule, so that many of them match.
      return { rule, name: next(2) === 0 ? text(5, false) : rule.replaceAll('*', () => text(2, false)) };
    });
    const answers = await inSql(pairs);
    const expected = pairs.map((pair) => matchesRuleName(pair.rule, pair.name));
    expect(pairs.filter((_, i) => answers[i] !== expected[i]).slice(0, 5)).toEqual([]);
    expect(expected.filter(Boolean).length).toBeGreaterThan(3000);
  });

  runDb('folds every character as foldRuleName, and trims as the normalizer', async () => {
    const chars: string[] = [];
    for (let code = 1; code <= 0xffff; code += 1) if (code < 0xd800 || code > 0xdfff) chars.push(String.fromCharCode(code));
    const rows = await getTestDb().execute(sql`
      SELECT c AS char, ${foldRuleNameSql(sql`c`)} AS folded, ${trimSql(sql`c || 'x' || c`)} AS trimmed
      FROM jsonb_array_elements_text(${JSON.stringify(chars)}::jsonb) AS c`) as unknown as Array<{ char: string; folded: string; trimmed: string }>;
    expect(rows).toHaveLength(chars.length);
    expect(rows.filter((row) => row.folded !== foldRuleName(row.char)).map((row) => row.char.charCodeAt(0).toString(16))).toEqual([]);
    expect(rows.filter((row) => row.trimmed !== `${row.char}x${row.char}`.trim()).map((row) => row.char.charCodeAt(0).toString(16))).toEqual([]);
  });
});
