import type { WispMention } from '@breeze/shared';

/**
 * Live names in a chat reply (docs/agents/wisp-experience.md rule 4): the
 * server says which names in the text are real objects (`WispMention`), and
 * these helpers cut the text at them. Only a name the server resolved is ever
 * linked, and its href is the server's, so a reply cannot make up a link.
 */
export type MentionIndex = { byName: ReadonlyMap<string, WispMention>; pattern: RegExp | null };

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function mentionIndex(mentions: Iterable<WispMention>): MentionIndex {
  const byName = new Map([...mentions].map((m) => [m.name, m]));
  if (byName.size === 0) return { byName, pattern: null };
  // Longest first: "Northwind Dental" must win over "Northwind".
  const names = [...byName.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  // A hyphen joins hostnames, so it counts as part of a word on both sides.
  return { byName, pattern: new RegExp(`(?<![\\p{L}\\p{N}_-])(?:${names.join('|')})(?![\\p{L}\\p{N}_-])`, 'gu') };
}

export function splitByMentions(text: string, { byName, pattern }: MentionIndex): Array<string | WispMention> {
  if (!pattern) return [text];
  const parts: Array<string | WispMention> = [];
  let from = 0;
  for (const match of text.matchAll(pattern)) {
    const mention = byName.get(match[0]);
    if (!mention) continue;
    if (match.index > from) parts.push(text.slice(from, match.index));
    parts.push(mention);
    from = match.index + match[0].length;
  }
  if (from < text.length || parts.length === 0) parts.push(text.slice(from));
  return parts;
}

/** The part of a hast node this plugin reads; react-markdown passes the full tree. */
type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

const SKIP = new Set(['a', 'pre']);

/** Rehype plugin: wrap each known name in a link. A code block and an existing link stay as written. */
export function rehypeMentions(index: MentionIndex) {
  const walk = (node: HastNode): void => {
    if (!node.children || (node.tagName && SKIP.has(node.tagName))) return;
    node.children = node.children.flatMap((child): HastNode[] => {
      if (child.type !== 'text' || !child.value) {
        walk(child);
        return [child];
      }
      return splitByMentions(child.value, index).map((part) => typeof part === 'string'
        ? { type: 'text', value: part }
        : {
          type: 'element',
          tagName: 'a',
          properties: { href: part.href, 'data-mention': part.name },
          children: [{ type: 'text', value: part.name }],
        });
    });
  };
  return (tree: HastNode) => { if (index.pattern) walk(tree); };
}
