// Hides "download and run this" comments posted by accounts with no tie to the
// repository, and tells the maintainers. Driven by
// .github/workflows/hide-lure-comments.yml.
//
// The text of a comment is only ever read and pattern-matched here. It is never
// executed, interpolated into a shell, echoed back into the notice, or logged.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Accounts GitHub ties to the repository. Everyone else (NONE, FIRST_TIMER,
// FIRST_TIME_CONTRIBUTOR, MANNEQUIN, or a value we do not know) is checked.
const ASSOCIATED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR']);

// No command is exempt. An exemption for a "known good" installer has to parse
// the line the way a shell would, and every gap between the two hides a second
// command. Hiding is reversible, so a maintainer restores a false match.

const PS_RUN = /\b(?:iex|invoke-expression)\b/iu;
const PS_FETCH = /\b(?:irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring|downloadfile|start-bitstransfer)\b/iu;
const PIPE_TO_SHELL = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/iu;
const SHELL_SUBSTITUTION = /\b(?:ba|z|da|k)?sh\b\s+(?:-c\s+["']?\$\(|<\()\s*(?:curl|wget)\b/iu;

// Checked per line.
const LINE_RULES = [
  { rule: 'powershell-download-and-run', test: (line) => PS_RUN.test(line) && PS_FETCH.test(line) },
  { rule: 'pipe-to-shell', test: (line) => PIPE_TO_SHELL.test(line) || SHELL_SUBSTITUTION.test(line) },
  { rule: 'script-host-url', test: (line) => /\b(?:mshta|regsvr32|rundll32)(?:\.exe)?\b[^\n]*(?:https?:|javascript:|vbscript:)/iu.test(line) },
  { rule: 'encoded-powershell', test: (line) => /\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*\s-e(?:nc|ncodedcommand)?\s+[A-Za-z0-9+/=]{40,}/iu.test(line) },
  { rule: 'lolbin-download', test: (line) => /\bcertutil(?:\.exe)?\b[^\n]*-urlcache\b|\bbitsadmin(?:\.exe)?\b[^\n]*\/transfer\b/iu.test(line) },
];

// A link to an archive together with the password to open it. The password is
// what gets the payload past mail and browser scanning.
const ARCHIVE_LINK = /https?:\/\/[^\s"'`<>)\]]+\.(?:zip|rar|7z)\b/iu;
const ARCHIVE_PASSWORD = /\bpass(?:word|code)?\b\s*(?:is\b|[:=])/iu;

// A fetch and a run within this many characters of each other count as one
// command, so splitting them across lines or a variable does not hide them.
const PS_PAIR_WINDOW = 400;

function powershellPairAcrossLines(text) {
  const fetches = [...text.matchAll(new RegExp(PS_FETCH.source, 'giu'))].map((m) => m.index);
  if (fetches.length === 0) return false;
  for (const run of text.matchAll(new RegExp(PS_RUN.source, 'giu'))) {
    if (fetches.some((at) => Math.abs(at - run.index) <= PS_PAIR_WINDOW)) return true;
  }
  return false;
}

export function findLure(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  for (const line of text.split(/\r?\n/u)) {
    for (const { rule, test } of LINE_RULES) {
      if (test(line)) return { rule };
    }
  }
  if (powershellPairAcrossLines(text)) return { rule: 'powershell-download-and-run' };
  if (ARCHIVE_LINK.test(text) && ARCHIVE_PASSWORD.test(text)) return { rule: 'password-archive' };
  return null;
}

function subject(kind, threadKind, thread, item) {
  return {
    kind,
    nodeId: item.node_id,
    threadId: thread.node_id,
    threadKind,
    number: thread.number,
    body: item.body ?? '',
    association: item.author_association,
    login: item.user?.login,
    userType: item.user?.type,
  };
}

// Maps a webhook payload to the text to check. Returns null for anything else.
export function subjectFromEvent(eventName, payload) {
  switch (eventName) {
    case 'issue_comment':
      return payload.issue && payload.comment ? subject('comment', 'issue', payload.issue, payload.comment) : null;
    case 'issues':
      return payload.issue ? subject('body', 'issue', payload.issue, payload.issue) : null;
    case 'discussion_comment':
      return payload.discussion && payload.comment
        ? subject('comment', 'discussion', payload.discussion, payload.comment) : null;
    case 'discussion':
      return payload.discussion ? subject('body', 'discussion', payload.discussion, payload.discussion) : null;
    default:
      return null;
  }
}

// The event can be minutes old, so the comment is read again before acting.
const READ_SUBJECT = `query ReadSubject($id:ID!){node(id:$id){__typename
  ...on Comment{body authorAssociation author{__typename login}}
  ...on Minimizable{isMinimized}
}}`;
const HIDE_COMMENT = 'mutation HideComment($id:ID!){minimizeComment(input:{subjectId:$id,classifier:SPAM}){minimizedComment{isMinimized}}}';
const COMMENT_PAGE = 'comments(last:100,before:$before){nodes{body author{__typename login}} pageInfo{hasPreviousPage startCursor}}';
const THREAD_COMMENTS = `query ThreadComments($id:ID!,$before:String){node(id:$id){
  ...on Issue{${COMMENT_PAGE}} ...on PullRequest{${COMMENT_PAGE}} ...on Discussion{${COMMENT_PAGE}}
}}`;
const POST_ISSUE_NOTICE = 'mutation PostIssueNotice($id:ID!,$body:String!){addComment(input:{subjectId:$id,body:$body}){clientMutationId}}';
const POST_DISCUSSION_NOTICE = 'mutation PostDiscussionNotice($id:ID!,$body:String!){addDiscussionComment(input:{discussionId:$id,body:$body}){clientMutationId}}';

const EXPECTED_TYPES = {
  comment: new Set(['IssueComment', 'DiscussionComment']),
  body: new Set(['Issue', 'Discussion']),
};

// The current state of the comment or opening text, or null when it is gone.
// Throws when the answer does not say, so an unclear state is never acted on.
async function readSubject(graphql, item) {
  let node;
  try {
    ({ node } = await graphql(READ_SUBJECT, { id: item.nodeId }));
  } catch (err) {
    if (err.types?.includes('NOT_FOUND')) return null;
    throw err;
  }
  if (node === null) return null;
  if (!EXPECTED_TYPES[item.kind].has(node?.__typename) || typeof node.body !== 'string'
    || (item.kind === 'comment' && typeof node.isMinimized !== 'boolean')) {
    throw new Error('GitHub returned an unexpected answer');
  }
  return node;
}

// Why the current state calls for nothing, or null when it is still a lure.
function reasonToSkip(node) {
  if (!node) return 'gone';
  if (node.isMinimized) return 'already-hidden';
  if (node.author?.__typename === 'Bot') return 'bot';
  if (ASSOCIATED.has(node.authorAssociation)) return 'associated';
  return findLure(node.body) ? null : 'no-match';
}

const noticeMarker = (nodeId) => `<!-- hide-lure-comments:notice ${nodeId} -->`;

// Anyone can type the marker, and another workflow can repeat somebody's text
// under the same bot account. So it counts only as the first thing in a comment
// by the account that GITHUB_TOKEN posts as.
async function hasNotice(graphql, item) {
  const marker = noticeMarker(item.nodeId);
  let before = null;
  do {
    const { node } = await graphql(THREAD_COMMENTS, { id: item.threadId, before });
    if (!node?.comments) throw new Error('GitHub did not return the comments of the thread');
    const { nodes, pageInfo } = node.comments;
    if (nodes.some(({ author, body }) => author?.__typename === 'Bot' && author.login === 'github-actions'
      && body.startsWith(marker))) return true;
    before = pageInfo.hasPreviousPage ? pageInfo.startCursor : null;
  } while (before !== null);
  return false;
}

function noticeBody({ item, notify }) {
  const state = item.kind === 'comment'
    ? 'A comment here was hidden automatically.'
    : 'The text that opens this thread cannot be hidden automatically and needs a maintainer.';
  const cc = notify.length > 0 ? `\n\ncc ${notify.map((login) => `@${login}`).join(' ')}` : '';
  return [
    noticeMarker(item.nodeId),
    `**Do not run it.** ${state} It told readers to download and run something on their computer.`,
    '',
    'Breeze maintainers never ask you to paste a command that downloads and runs code from another site. If you already ran it, treat that computer as compromised.',
    '',
    'If this is a mistake, a maintainer will correct it.',
  ].join('\n') + cc;
}

// Makes text from outside safe to log. The runner reads `::name::` at the start
// of a line and `##[name]` anywhere in it as commands, so only plain characters
// stay, on one line, and no two colons stand together.
export function plain(value) {
  return String(value).replace(/[^\w .,:;()/-]+/gu, ' ').replace(/:(?:\s*:)+/gu, ':').trim().slice(0, 300);
}

export async function handleEvent({ eventName, payload, graphql, notify = [], log = console }) {
  const item = subjectFromEvent(eventName, payload);
  if (!item) return { action: 'skipped', reason: 'unsupported-event' };
  if (item.userType === 'Bot') return { action: 'skipped', reason: 'bot' };
  if (ASSOCIATED.has(item.association)) return { action: 'skipped', reason: 'associated' };

  const hit = findLure(item.body);
  if (!hit) return { action: 'skipped', reason: 'no-match' };

  const where = `${item.kind === 'comment' ? 'Comment' : 'Opening text'} on #${Number(item.number)}`;
  const failed = (action, message) => {
    log.error(`${where}: ${message}`);
    return { action, rule: hit.rule, errors: 1 };
  };

  let reason;
  try {
    reason = reasonToSkip(await readSubject(graphql, item));
  } catch (err) {
    return failed('failed', `matched ${hit.rule}, but its current state could not be read (${plain(err.message)}). Nothing was hidden or posted, so check it by hand.`);
  }
  if (reason) return { action: 'skipped', reason };

  if (item.kind === 'comment') {
    let refused = 'GitHub accepted the request without effect';
    let hidden = false;
    try {
      const data = await graphql(HIDE_COMMENT, { id: item.nodeId });
      hidden = data.minimizeComment?.minimizedComment?.isMinimized === true;
    } catch (err) {
      refused = plain(err.message);
    }
    if (!hidden) {
      return failed('failed', `matched ${hit.rule} and may still be visible, because the hide did not work (${refused}). No notice was posted, so hide it by hand.`);
    }
  }

  const action = item.kind === 'comment' ? 'hidden' : 'flagged';
  try {
    if (!await hasNotice(graphql, item)) {
      await graphql(item.threadKind === 'discussion' ? POST_DISCUSSION_NOTICE : POST_ISSUE_NOTICE, {
        id: item.threadId,
        body: noticeBody({ item, notify }),
      });
    }
  } catch (err) {
    return failed(action, `matched ${hit.rule}, but the notice could not be posted (${plain(err.message)}). ${action === 'hidden' ? 'The comment is hidden. A new run skips a hidden comment, so post the warning by hand.' : 'The text is still visible, so check it by hand.'}`);
  }
  return { action, rule: hit.rule, errors: 0 };
}

export function createGraphql(token, fetchImpl = fetch) {
  return async (query, variables) => {
    const res = await fetchImpl('https://api.github.com/graphql', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.errors?.length || !body.data) {
      const detail = body.errors?.map((e) => e.message).join('; ') || (res.ok ? 'no data' : '');
      throw Object.assign(new Error(`HTTP ${res.status} ${detail}`.trim()), {
        types: body.errors?.map((e) => e.type) ?? [],
      });
    }
    return body.data;
  };
}

function readEvent(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    // The parser's own message quotes the file, which holds the comment.
    throw new Error('the event file could not be read');
  }
}

async function main() {
  const token = process.env.GH_TOKEN;
  const eventName = process.env.GITHUB_EVENT_NAME;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!token || !eventName || !eventPath) throw new Error('GH_TOKEN, GITHUB_EVENT_NAME and GITHUB_EVENT_PATH are required');
  const notify = (process.env.LURE_NOTIFY ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const result = await handleEvent({
    eventName,
    payload: readEvent(eventPath),
    graphql: createGraphql(token),
    notify,
    log: { error: (m) => console.log(`::error::${m}`) },
  });
  console.log(`action=${result.action}${result.rule ? ` rule=${result.rule}` : ''}${result.reason ? ` reason=${result.reason}` : ''}`);
  // A lure we matched but could not hide or flag must show as a red run.
  if (result.errors > 0) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.log(`::error::${plain(err.message)}`);
    process.exitCode = 1;
  });
}
