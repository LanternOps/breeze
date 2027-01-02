#!/usr/bin/env node
// Lists recent issue, pull request and discussion comments from accounts with
// no tie to the repository that match a download-and-run lure. Read-only.
// Usage (from the repo root): node .claude/skills/gh-queue/scripts/lure-comment-sweep.mjs [days=14]
// Uses the same matcher as the Hide Lure Comments workflow, so this catches
// anything posted before that workflow existed or while it was failing.
import { execFileSync } from 'node:child_process';

import { findLure } from '../../../../.github/scripts/hide-lure-comments.mjs';

const REPO = 'LanternOps/breeze';
const ASSOCIATED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR']);
const days = Number(process.argv[2] ?? 14);
if (!Number.isFinite(days) || days <= 0) throw new Error('days must be a positive number');
const since = new Date(Date.now() - days * 86_400_000).toISOString();

const gh = (args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }));

const hits = [];
const check = (where, url, login, association, isBot, body, hidden) => {
  if (isBot || ASSOCIATED.has(association)) return;
  const hit = findLure(body);
  if (hit) hits.push(`${hidden === null ? 'unknown' : hidden ? 'hidden ' : 'VISIBLE'}\t${where}\t${login}\t${hit.rule}\t${url}`);
};

// Issue and pull request conversation comments. `--slurp` gives one array per page.
const pages = gh(['api', '--paginate', '--slurp', `repos/${REPO}/issues/comments?since=${since}&per_page=100`]);
let scanned = 0;
for (const c of pages.flat()) {
  scanned += 1;
  // REST does not say whether a comment is minimized, so these print "unknown": open the link.
  check('issue/pr', c.html_url, c.user?.login, c.author_association, c.user?.type === 'Bot', c.body, null);
}

// Discussion comments and replies on the 50 most recently updated discussions.
const query = `{ repository(owner:"LanternOps", name:"breeze") {
  discussions(first:50, orderBy:{field:UPDATED_AT, direction:DESC}) { nodes { number updatedAt
    comments(last:30) { nodes { url body isMinimized authorAssociation author{login __typename}
      replies(last:20) { nodes { url body isMinimized authorAssociation author{login __typename} } } } } } } } }`;
for (const d of gh(['api', 'graphql', '-f', `query=${query}`]).data.repository.discussions.nodes) {
  if (d.updatedAt < since) continue;
  for (const c of d.comments.nodes) {
    for (const item of [c, ...c.replies.nodes]) {
      scanned += 1;
      check(`discussion #${d.number}`, item.url, item.author?.login, item.authorAssociation,
        item.author?.__typename === 'Bot', item.body, item.isMinimized);
    }
  }
}

console.log(`scanned ${scanned} comments since ${since.slice(0, 10)}; ${hits.length} match`);
for (const line of hits) console.log(line);
