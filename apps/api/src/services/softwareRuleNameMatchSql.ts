/**
 * `matchesRuleName` (softwareRuleNameMatch.ts) in SQL, for a statement that
 * asks of many titles at once whether a stored rule covers them. Both sides
 * must give one answer: the shared cases (softwareRuleNameCases.fixtures.ts)
 * run through the function in a unit test and through these expressions in
 * softwareRuleNameMatchSql.integration.test.ts.
 *
 * Case is folded as the function folds it, one character at a time: LOWER and
 * a database locale join names that the function tells apart (the Kelvin sign
 * and K), and split others.
 */
import { sql, type SQL } from 'drizzle-orm';
import { foldRuleName } from './softwareRuleNameMatch';

/** Every character above ASCII that the function folds to another one, and what it folds to. */
const FOLDED = (() => {
  let from = '';
  let to = '';
  for (let code = 0x80; code <= 0xffff; code += 1) {
    if (code >= 0xd800 && code <= 0xdfff) continue; // half of a pair: folds to itself
    const char = String.fromCharCode(code);
    const folded = foldRuleName(char);
    if (folded === char) continue;
    from += char;
    to += folded;
  }
  return { from, to };
})();

/** What String.prototype.trim removes: rule names and vendors are trimmed before they are matched. */
const WHITESPACE = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
/** The characters that `*` does not match. */
const LINE_BREAKS = '\n\r\u2028\u2029';

export const trimSql = (text: SQL): SQL => sql`btrim(${text}, ${WHITESPACE})`;

/** foldRuleName. In the "C" collation `upper` changes ASCII letters only. */
export const foldRuleNameSql = (text: SQL): SQL => sql`(CASE
    WHEN octet_length(${text}) = char_length(${text}) THEN upper(${text} COLLATE "C")
    ELSE translate(upper(${text} COLLATE "C"), ${FOLDED.from}, ${FOLDED.to}) END)`;

/** The LIKE pattern of a folded rule name in which `*` is a wildcard. */
export const wildcardLikeSql = (folded: SQL): SQL =>
  sql`replace(replace(replace(replace(${folded}, ${'\\'}, ${'\\\\'}), '%', ${'\\%'}), '_', ${'\\_'}), '*', '%')`;

/**
 * The same as a regular expression in which `*` stops at a line break. LIKE
 * cannot say that, and only a name with a line break needs it.
 */
export const wildcardRegexSql = (folded: SQL): SQL =>
  sql`('^' || replace(regexp_replace(${folded}, ${'([][\\\\.^$|?+(){}])'}, ${'\\\\\\1'}, 'g'), '*', ${`[^${LINE_BREAKS}]*`}) || '$')`;

/** True where the folded name matches the wildcard rule that the two patterns were made from. */
export const matchesWildcardSql = (foldedName: SQL, like: SQL, regex: SQL): SQL => sql`(${foldedName} LIKE ${like}
    AND (${foldedName} = translate(${foldedName}, ${LINE_BREAKS}, '') OR ${foldedName} ~ ${regex}))`;
