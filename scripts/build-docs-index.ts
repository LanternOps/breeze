import { promises as fs } from 'node:fs';
import path from 'node:path';

type DocsSection =
  | 'getting-started'
  | 'deploy'
  | 'agents'
  | 'security'
  | 'features'
  | 'backup'
  | 'monitoring'
  | 'reference';

interface DocsIndexSection {
  /** Raw `##`/`###` heading text; '' for the intro before the first heading. */
  heading: string;
  /** Rendered heading id (github-slugger, as Starlight emits it); '' for the intro. */
  anchor: string;
  /** Section body with MDX imports/components stripped; code fences kept verbatim. */
  text: string;
}

interface DocsIndexEntry {
  path: string;
  title: string;
  description: string;
  headings: string[];
  section: DocsSection;
  sections: DocsIndexSection[];
  /** Feature maturity registry key of a feature hidden by default that the whole page documents. */
  feature?: string;
}

const docsRoot = path.resolve('apps/docs/src/content/docs');
const outputPath = path.resolve('apps/api/src/data/docsIndex.json');
const maturityMapPath = path.resolve('apps/docs/maturity-map.json');
const allowedSections = new Set<DocsSection>([
  'getting-started',
  'deploy',
  'agents',
  'security',
  'features',
  'backup',
  'monitoring',
  'reference'
]);

async function collectMdxFiles(dirPath: string): Promise<string[]> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const entryPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      return collectMdxFiles(entryPath);
    }

    if (entry.isFile() && entry.name.endsWith('.mdx')) {
      return [entryPath];
    }

    return [];
  }));

  return files.flat();
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }

  return trimmed;
}

function parseFrontmatter(source: string): { metadata: Record<string, string>; body: string } {
  const lines = source.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') {
    return { metadata: {}, body: source };
  }

  let closingIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === '---') {
      closingIndex = i;
      break;
    }
  }

  if (closingIndex === -1) {
    return { metadata: {}, body: source };
  }

  const metadata: Record<string, string> = {};
  for (const line of lines.slice(1, closingIndex)) {
    if (!line || /^\s/.test(line)) continue;
    const colonIndex = line.indexOf(':');
    if (colonIndex === -1) continue;

    const key = line.slice(0, colonIndex).trim();
    const value = line.slice(colonIndex + 1).trim();
    if (!key) continue;
    metadata[key] = stripQuotes(value);
  }

  return {
    metadata,
    body: lines.slice(closingIndex + 1).join('\n')
  };
}

const FENCE_RE = /^\s*(```|~~~)/;
const SECTION_HEADING_RE = /^###?\s+(.+?)\s*$/;
const ANY_HEADING_RE = /^#{1,6}\s+(.+?)\s*$/;

function cleanHeading(raw: string): string {
  return raw.replace(/\s+#+\s*$/, '').trim();
}

function extractHeadings(body: string): string[] {
  const headings: string[] = [];
  let inCodeFence = false;

  for (const line of body.split(/\r?\n/)) {
    if (line.trim().startsWith('```')) {
      inCodeFence = !inCodeFence;
      continue;
    }

    if (inCodeFence) continue;

    const match = line.match(SECTION_HEADING_RE);
    if (!match) continue;

    const heading = cleanHeading(match[1] ?? '');
    if (heading) headings.push(heading);
  }

  return headings;
}

/** Heading markdown → the text Astro renders, which is what the slugger sees. */
function headingPlainText(heading: string): string {
  return heading
    .replace(/<[^>]+>/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .replace(/\*/g, '');
}

/** github-slugger (Astro's rehypeHeadingIds): lowercase, drop punctuation, spaces → '-', dedupe with -N. */
function createSlugger(): (heading: string) => string {
  const occurrences = new Map<string, number>();
  return (heading) => {
    const original = headingPlainText(heading)
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
      .replace(/ /g, '-');
    let slug = original;
    while (occurrences.has(slug)) {
      const next = (occurrences.get(original) ?? 0) + 1;
      occurrences.set(original, next);
      slug = `${original}-${next}`;
    }
    occurrences.set(slug, 0);
    return slug;
  };
}

function attrValue(attrs: string, name: string): string | undefined {
  const match = attrs.match(new RegExp(`\\b${name}=(?:"([^"]*)"|'([^']*)')`));
  return match ? (match[1] ?? match[2]) : undefined;
}

/**
 * Names the page imports (`import { Aside, Tabs } from '...'`, `import Foo from '...'`).
 * Only these are MDX components; any other `<Capitalized>` token is prose, e.g. the
 * `<PUBLIC_APP_URL>` placeholder in a documented redirect URI.
 */
function importedComponentNames(body: string): string[] {
  const names = new Set<string>();
  for (const match of body.matchAll(/^import\s+([^'"]+?)\s+from\s+['"][^'"]+['"]/gm)) {
    const clause = match[1] ?? '';
    const named = clause.match(/\{([^}]*)\}/);
    for (const part of named?.[1]?.split(',') ?? []) {
      const local = part.split(/\s+as\s+/).pop()?.trim();
      if (local && /^[A-Z]\w*$/.test(local)) names.add(local);
    }
    const defaultName = clause.replace(/\{[^}]*\}/, '').replace(/,/g, ' ').trim().split(/\s+/)[0];
    if (defaultName && /^[A-Z]\w*$/.test(defaultName)) names.add(defaultName);
  }
  return [...names];
}

const INLINE_CODE_RE = /`[^`\n]+`/g;

/** Strips MDX-only syntax from prose (never from code fences or inline code) so the model reads plain markdown. */
function cleanProse(prose: string, components: string[]): string {
  // Inline code is literal text: mask it so neither the component nor the ESM
  // patterns below can touch it.
  const codeSpans: string[] = [];
  let text = prose.replace(INLINE_CODE_RE, (span) => `\u0000${codeSpans.push(span) - 1}\u0000`);

  text = text
    .replace(/^import\s+(?:[^'"\n]+\s+from\s+)?['"][^'"\n]+['"];?\s*$/gm, '')
    .replace(/^export\s+(?:const|let|var|function|default)\b.*$/gm, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '');

  if (components.length > 0) {
    const names = components.join('|');
    text = text
      .replace(new RegExp(`<(${names})\\b([^>]*?)\\/>`, 'g'), (_m, _tag: string, attrs: string) => {
        const label = attrValue(attrs, 'title') ?? attrValue(attrs, 'label');
        return label ? `**${label}**` : '';
      })
      .replace(new RegExp(`<(${names})\\b([^>]*)>`, 'g'), (_m, _tag: string, attrs: string) => {
        const label = attrValue(attrs, 'label') ?? attrValue(attrs, 'title');
        return label ? `**${label}:**` : '';
      })
      .replace(new RegExp(`<\\/(${names})\\s*>`, 'g'), '');
  }

  return text
    .replace(/\u0000(\d+)\u0000/g, (_m, index: string) => codeSpans[Number(index)] ?? '')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .join('\n');
}

function cleanSectionText(lines: string[], components: string[]): string {
  const parts: string[] = [];
  let prose: string[] = [];
  let fence: string[] | null = null;

  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      if (fence) {
        fence.push(line.trim());
        parts.push(fence.join('\n'));
        fence = null;
      } else {
        parts.push(cleanProse(prose.join('\n'), components));
        prose = [];
        fence = [line.trim()];
      }
      continue;
    }
    if (fence) fence.push(line);
    else prose.push(line);
  }
  if (fence) parts.push(fence.join('\n'));
  parts.push(cleanProse(prose.join('\n'), components));

  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Splits the body at `##`/`###` headings (the same ones `headings` lists) into searchable sections. */
function extractSections(body: string): DocsIndexSection[] {
  const slug = createSlugger();
  const components = importedComponentNames(body);
  const sections: DocsIndexSection[] = [];
  let current = { heading: '', anchor: '', lines: [] as string[] };
  let inCodeFence = false;

  const flush = () => {
    const text = cleanSectionText(current.lines, components);
    if (current.heading || text) {
      sections.push({ heading: current.heading, anchor: current.anchor, text });
    }
  };

  for (const line of body.split(/\r?\n/)) {
    if (FENCE_RE.test(line)) {
      inCodeFence = !inCodeFence;
      current.lines.push(line);
      continue;
    }

    const anyHeading = inCodeFence ? null : line.match(ANY_HEADING_RE);
    if (anyHeading) {
      const heading = cleanHeading(anyHeading[1] ?? '');
      const anchor = heading ? slug(heading) : '';
      if (heading && SECTION_HEADING_RE.test(line)) {
        flush();
        current = { heading, anchor, lines: [] };
        continue;
      }
    }

    current.lines.push(line);
  }
  flush();

  return sections;
}

/**
 * Route path -> feature key for every page apps/docs/maturity-map.json lists under
 * `hidden` (features hidden by default, whose pages the docs keep out of the
 * sidebar). search_documentation drops these pages unless the feature is previewed.
 * Beta pages are not keyed: beta features are always visible, and a `section`
 * page mixes the feature with generally available content.
 */
async function loadHiddenFeaturePages(): Promise<Map<string, string>> {
  const map = JSON.parse(await fs.readFile(maturityMapPath, 'utf8')) as { hidden?: Record<string, string[]> };
  const pages = new Map<string, string>();
  for (const [key, keyPages] of Object.entries(map.hidden ?? {})) {
    for (const page of keyPages) {
      const routePath = `/${page}/`;
      const existing = pages.get(routePath);
      if (existing && existing !== key) {
        throw new Error(`${maturityMapPath}: ${page} is listed under both ${existing} and ${key}`);
      }
      pages.set(routePath, key);
    }
  }
  return pages;
}

function buildDocPath(filePath: string): { routePath: string; section: DocsSection | null } {
  const relativePath = path.relative(docsRoot, filePath);
  const normalized = relativePath.split(path.sep).join('/');
  const withoutExtension = normalized.replace(/\.mdx$/, '');
  const segments = withoutExtension.split('/');
  const firstSegment = segments[0];

  if (!firstSegment || !allowedSections.has(firstSegment as DocsSection)) {
    return { routePath: `/${withoutExtension}/`, section: null };
  }

  return {
    routePath: `/${withoutExtension}/`,
    section: firstSegment as DocsSection
  };
}

async function main(): Promise<void> {
  const mdxFiles = await collectMdxFiles(docsRoot);
  const hiddenFeaturePages = await loadHiddenFeaturePages();
  const docsEntries: DocsIndexEntry[] = [];

  for (const filePath of mdxFiles) {
    const basename = path.basename(filePath);
    if (basename === 'index.mdx' || basename === '404.mdx') {
      continue;
    }

    const raw = await fs.readFile(filePath, 'utf8');
    const { metadata, body } = parseFrontmatter(raw);
    const { routePath, section } = buildDocPath(filePath);

    if (!section) {
      console.warn(`[build-docs-index] Skipping ${filePath}: section not in allowedSections`);
      continue;
    }

    if (!metadata.title) {
      console.warn(`[build-docs-index] Warning: ${filePath} has no title in frontmatter`);
    }

    const feature = hiddenFeaturePages.get(routePath);
    docsEntries.push({
      path: routePath,
      title: metadata.title ?? '',
      description: metadata.description ?? '',
      headings: extractHeadings(body),
      section,
      sections: extractSections(body),
      ...(feature ? { feature } : {})
    });
  }

  const indexed = new Set(docsEntries.map((entry) => entry.path));
  const missing = [...hiddenFeaturePages.keys()].filter((routePath) => !indexed.has(routePath));
  if (missing.length > 0) {
    throw new Error(`${maturityMapPath} lists pages that were not indexed: ${missing.join(', ')}`);
  }

  docsEntries.sort((left, right) => left.path.localeCompare(right.path));

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, `${JSON.stringify(docsEntries, null, 2)}\n`, 'utf8');

  const totalMdx = mdxFiles.filter((f) => !['index.mdx', '404.mdx'].includes(path.basename(f))).length;
  console.log(`Indexed ${docsEntries.length} of ${totalMdx} docs into ${outputPath}`);
  if (docsEntries.length === 0) {
    console.error('[build-docs-index] WARNING: Zero docs indexed — search_documentation will not return results');
  }
}

main().catch((error) => {
  console.error('Failed to build docs index:', error);
  process.exitCode = 1;
});
