// The time until each page can be used, for one or more builds in turn.
//   npx tsx page-scripts/time.ts <out.json> <runs> <pages or "all"> <lines or "all"> <name=dist[+named][+idle]> […]
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { LINES, startFront, type Trial } from './front';
import { launch, paths, visit, type Visit } from './visit';

const [out, runs, pages, lines, ...builds] = process.argv.slice(2);
const names = pages === 'all' ? Object.keys(paths) : pages!.split(',');
const chosen = LINES.filter((_, index) => lines === 'all' || lines!.split(',').includes(String(index)));
const fronts = await Promise.all(builds.map(async (given, index) => {
  const [build, rest] = given.split('=') as [string, string], [dist, ...trials] = rest.split('+') as [string, ...Trial[]];
  return { build, front: await startFront(resolve(dist), 14392 + index, trials) };
}));
// A name stands for one build: give a new file for a build that has changed.
type Row = { build: string; line: string; page: string; run: number } & (Visit | { failed: string });
const rows: Row[] = existsSync(out!) ? JSON.parse(readFileSync(out!, 'utf8')) : [];
try {
  // The builds take turns within a run, so that a slow minute of the machine meets all of them.
  for (let run = 0; run < Number(runs); run += 1) for (const line of chosen) for (const page of names) for (const { build, front } of fronts) {
    if (rows.some((row) => row.build === build && row.line === line.name && row.page === page && row.run === run)) continue;
    const browser = await launch(front);
    try {
      const seen = await visit(browser, front, line, page);
      rows.push({ build, line: line.name, page, run, ...seen });
      const say = ({ usable, scripts, scriptKB, lastScript, blocked }: Visit['first']) => `${Math.round(usable)} ms, ${scripts} scripts, ${Math.round(scriptKB)} kB, last ${Math.round(lastScript)}, blocked ${Math.round(blocked)}`;
      console.log(`${build} | ${line.name} | ${page} #${run}: ${say(seen.first)} || then ${say(seen.second)}${seen.errors.length ? ` ERRORS ${seen.errors.join(' / ')}` : ''}${seen.unanswered.length ? ` UNANSWERED ${seen.unanswered.join(', ')}` : ''}`);
    } catch (error) {
      rows.push({ build, line: line.name, page, run, failed: (error as Error).message.split('\n')[0]! });
      console.log(`${build} | ${line.name} | ${page} #${run}: FAILED ${(error as Error).message.split('\n')[0]}`);
    }
    await browser.close();
    writeFileSync(out!, JSON.stringify(rows));
  }
} finally { for (const { front } of fronts) front.stop(); }
process.exit(0);
