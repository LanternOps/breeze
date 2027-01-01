/**
 * Rule names against installed names, with the answer of `matchesRuleName`.
 * One table for the function and for its SQL form (softwareRuleNameMatchSql.ts).
 */
export interface RuleNameCase {
  rule: string;
  name: string;
  matches: boolean;
  literal?: true;
}

const yes = (rule: string, name: string): RuleNameCase => ({ rule, name, matches: true });
const no = (rule: string, name: string): RuleNameCase => ({ rule, name, matches: false });

export const RULE_NAME_CASES: readonly RuleNameCase[] = [
  // Case
  yes('Zoom', 'zOOM'), no('Zoom', 'Zoom 5'), yes('ZOOM*', 'zoom rooms'), no('Zoom*', 'My Zoom'),
  // Accents: the case folds, the accent stays
  yes('café*', 'CAFÉ Bar'), no('cafe*', 'café bar'), yes('Ünïted*', 'ÜNÏTED app'), no('cafe\u0301', 'café'),
  // Letters that a database locale folds in another way
  no('K*', '\u212aelvin'), yes('\u212a*', '\u212aelvin'), no('ß*', 'SS app'), yes('ß*', 'ß app'), no('ß', '\u1e9e'),
  yes('σ*', 'ς app'), yes('Σ', 'ς'), yes('\u00b5*', '\u03bcTorrent'), yes('\u039c*', '\u00b5Torrent'),
  no('i*', 'İstanbul'), no('I*', 'ıstanbul'), no('ı', 'I'), yes('İ*', 'İstanbul'), no('s*', 'ſ app'), yes('ÿ', 'Ÿ'),
  yes('ǆ*', 'Ǆ app'), yes('ǅ*', 'ǆ app'), yes('я*', 'Яндекс'), no('ŉ', 'ʼN'), yes('ŉ*', 'ŉ app'),
  // Outside the basic plane a pair stays as it is
  yes('🔧*', '🔧 tool'), no('🔧*', '🔨 tool'), no('𐐨', '𐐀'), yes('𐐀*', '𐐀 app'), yes('*tool', '🔧 tool'),
  // Characters that LIKE or a regular expression would read as more than themselves
  no('100%', '1000'), yes('100%', '100%'), yes('100% *', '100% App'), no('100%*', '1000 App'), no('%*', 'Zoom'),
  no('a_c*', 'abc'), yes('a_c*', 'A_C 1'), no('*_*', 'abc'), yes('*_*', 'a_b'),
  yes('C:\\*', 'c:\\tools'), no('C:\\*', 'c:/tools'), yes('a\\%*', 'a\\% b'), no('a\\%*', 'a% b'), yes('*\\', 'a\\'), yes('a\\_*', 'a\\_b'),
  yes('Notepad++*', 'notepad++ 8'), no('Notepad++*', 'notepaddd 8'), no('a.c*', 'abc d'), yes('(x64)*', '(X64) app'),
  yes('[a-z]*', '[A-Z] app'), no('[a-z]*', 'b app'), yes('^a$|b*', '^A$|B c'), yes('a{2}?*', 'A{2}? b'), no('a{2}*', 'aab'),
  // `*` at the start, in the middle, several, doubled, alone
  yes('*Zoom', 'My zoom'), no('*Zoom', 'Zoom 5'), yes('Zoom*Client', 'Zoom Rooms Client'), yes('Zoom*Client', 'ZoomClient'),
  no('Zoom*Client', 'Zoom Rooms Clients'), yes('a*b*c', 'a1b2b3c'), no('a*b*c', 'a1c2b'), yes('a**b', 'ab'), no('ab*ba', 'aba'),
  yes('*', 'anything'), yes('**', 'x'), yes('*x*', 'x'), yes('Zoom*', 'Zoom'), yes('Zoom *', 'zoom '), no('Zoom *', 'zoom'),
  // Empty names
  yes('*', ''), no('a*', ''), no('Zoom', ''),
  // `*` stops at a line break; one that the rule names itself matches
  no('Zoom*', 'Zoom\nx'), no('*', 'a\r'), no('*', 'a\u2028b'), no('*x', 'a\u2029x'), yes('Zoom*\n*', 'Zoom 1\nx'), no('Zoom*', 'Zoom.\n'),
  yes('a.b*\n*', 'A.B c\nd'), no('a.b*\n*', 'axb c\nd'), yes('a\\*\n*', 'a\\b\nc'), yes('[x]*\r*', '[X] y\rz'), yes('*\u2028', 'a\u2028'),
  // A vertical tab, a form feed and the next-line character are no line breaks here
  yes('a*b', 'a\u000bb'), yes('a*b', 'a\u000cb'), yes('a*b', 'a\u0085b'), yes('a*b', 'a\tb'),
  // A name taken from the inventory as it is
  { rule: 'Zoom*', name: 'zoom*', matches: true, literal: true }, { rule: 'Zoom*', name: 'Zoom 5', matches: false, literal: true },
  { rule: 'σ*', name: 'Σ*', matches: true, literal: true },
];
