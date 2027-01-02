// Markdown table of the known vulnerabilities that have a fix, at any severity
// (security.yml, job fixable-findings-issue).
//
// The blocking Trivy scans read only HIGH and CRITICAL, so a medium or low
// finding with a fix never turns anything red. This table goes into one tracking
// issue. It blocks nothing.
//
// CLI: node fixable-findings.mjs <dir> <number of reports expected>
//   <dir> holds one folder per downloaded artifact, `fixable-<source>`, each with
//   a Trivy JSON report. Prints the table, or nothing when there are no findings.
//   Exits 2 when a report is missing or cannot be read: that is not a clean result.

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'];
// GitHub refuses an issue body over 65,536 characters.
const MAX_TABLE_LENGTH = 55_000;

const rank = (severity) => {
  const at = SEVERITIES.indexOf(severity);
  return at < 0 ? SEVERITIES.length : at;
};
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** One row per package version, over all reports: `[{ source, report }]`. */
export function collect(reports) {
  const rows = new Map();
  for (const { source, report } of reports) {
    for (const result of report.Results ?? []) {
      for (const v of result.Vulnerabilities ?? []) {
        if (!v.FixedVersion) continue;
        const key = `${v.PkgName}\n${v.InstalledVersion}`;
        const row = rows.get(key) ?? { pkg: v.PkgName, version: v.InstalledVersion, severity: v.Severity, advisories: new Map(), sources: new Set() };
        if (rank(v.Severity) < rank(row.severity)) row.severity = v.Severity;
        row.advisories.set(v.VulnerabilityID, { id: v.VulnerabilityID, fixed: v.FixedVersion, url: v.PrimaryURL });
        row.sources.add(source);
        rows.set(key, row);
      }
    }
  }
  return [...rows.values()]
    .map((row) => ({
      ...row,
      advisories: [...row.advisories.values()].sort((a, b) => byText(a.id, b.id)),
      sources: [...row.sources].sort(byText),
    }))
    .sort((a, b) => rank(a.severity) - rank(b.severity) || byText(a.pkg, b.pkg) || byText(a.version, b.version));
}

const clean = (text) => String(text).replace(/[\r\n`]+/g, ' ').trim().replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
/** As code, so that `@scope/name` does not mention a GitHub user. */
const code = (text) => `\`${clean(text)}\``;
const link = ({ id, url }) => (/^https:\/\/[^\s()<>|]+$/.test(url ?? '') ? `[${clean(id)}](${url})` : clean(id));

export function render(rows) {
  if (!rows.length) return '';
  const lines = ['| Severity | Package | Installed | Fixed in | Advisories | Found in |', '| --- | --- | --- | --- | --- | --- |'];
  let length = lines.join('\n').length;
  for (const [index, row] of rows.entries()) {
    const fixed = [...new Set(row.advisories.map((a) => a.fixed))].map(code).join('<br>');
    const line = `| ${clean(row.severity)} | ${code(row.pkg)} | ${code(row.version)} | ${fixed} | ${row.advisories.map(link).join('<br>')} | ${row.sources.map(clean).join('<br>')} |`;
    if (length + line.length > MAX_TABLE_LENGTH) {
      lines.push('', `${rows.length - index} more: see the scan artifacts of the run.`);
      break;
    }
    lines.push(line);
    length += line.length + 1;
  }
  return `${lines.join('\n')}\n`;
}

function readReports(dir, expected) {
  if (!dir || !/^[1-9]\d*$/.test(expected ?? '')) throw new Error('usage: fixable-findings.mjs <dir> <number of reports expected>');
  const reports = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('fixable-'))
    .map((entry) => {
      const files = readdirSync(join(dir, entry.name)).filter((name) => name.endsWith('.json'));
      if (files.length !== 1) throw new Error(`${entry.name}: expected one JSON report, found ${files.length}`);
      const report = JSON.parse(readFileSync(join(dir, entry.name, files[0]), 'utf8'));
      if (typeof report?.SchemaVersion !== 'number') throw new Error(`${entry.name}: not a Trivy report`);
      return { source: entry.name.slice('fixable-'.length), report };
    });
  if (reports.length !== Number(expected)) throw new Error(`expected ${expected} reports, found ${reports.length}: ${reports.map((r) => r.source).join(', ')}`);
  return reports;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(render(collect(readReports(process.argv[2], process.argv[3]))));
  } catch (error) {
    console.error(`fixable-findings: ${error.message}`);
    process.exit(2);
  }
}
