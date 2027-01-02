/** A page may be this much below its limit before the limit has to follow: a changed line moves a few bytes. */
const ROOM = { scripts: 3, gzipKB: 15 };

/**
 * What is wrong with the scripts of each page, in words.
 * @param found `{ page: { scripts, gzipKB, unnamed } }`, `unnamed`: scripts that the page does not name in its head
 * @param limits `{ page: { scripts, gzipKB } }`
 */
export function overLimits(found, limits) {
  const faults = [];
  for (const page of new Set([...Object.keys(found), ...Object.keys(limits)])) {
    if (!found[page] || !limits[page]) { faults.push(`${page}: stands only in ${found[page] ? 'addresses.mjs' : 'limits.json'}`); continue; }
    for (const [what, room] of Object.entries(ROOM)) {
      const now = found[page][what], limit = limits[page][what];
      if (now > limit) faults.push(`${page}: ${what} ${now}, more than the limit ${limit}. See what the page brings along: node page-scripts/count.mjs`);
      else if (now < limit - room) faults.push(`${page}: ${what} ${now}, lower its limit ${limit} in limits.json`);
    }
    if (found[page].unnamed > 0) faults.push(`${page}: ${found[page].unnamed} scripts are not named in its head`);
  }
  return faults;
}
