// The middle of the runs of time.ts, and the lowest and highest of them.
//   node page-scripts/report.mjs <out.json>
import { readFileSync } from 'node:fs';

const all = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const rows = all.filter((row) => !row.failed), failed = all.filter((row) => row.failed);
const unique = (key) => [...new Set(rows.map((row) => row[key]))];
const middle = (list) => { const sorted = [...list].sort((a, b) => a - b), at = (sorted.length - 1) / 2; return (sorted[Math.floor(at)] + sorted[Math.ceil(at)]) / 2; };
for (const line of unique('line')) for (const visit of ['first', 'second']) {
  console.log(`\n### ${line}, ${visit} page (ms until usable: middle, lowest to highest)\n`);
  console.log(`| page | ${unique('build').map((build) => `${build} | scripts, kB`).join(' | ')} |\n|${' --- |'.repeat(1 + 2 * unique('build').length)}`);
  for (const page of unique('page')) {
    console.log(`| ${page} | ${unique('build').map((build) => {
      const found = rows.filter((row) => row.line === line && row.page === page && row.build === build).map((row) => row[visit]);
      if (found.length === 0) return ' | ';
      const times = found.map(({ usable }) => Math.round(usable));
      return `${Math.round(middle(times))} (${Math.min(...times)} to ${Math.max(...times)}) | ${Math.round(middle(found.map(({ scripts }) => scripts)))}, ${Math.round(middle(found.map(({ scriptKB }) => scriptKB)))}`;
    }).join(' | ')} |`);
  }
}
const faults = rows.filter(({ errors, unanswered }) => errors.length + unanswered.length > 0);
console.log(`\n${rows.length} visits, ${faults.length} with an error in the page or a question without an answer.`);
for (const { build, line, page, run, failed: why } of failed) console.log(`NOT IN THE NUMBERS: ${build}, ${line}, ${page} #${run}: ${why}`);
