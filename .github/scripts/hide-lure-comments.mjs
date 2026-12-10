// Hides "download and run this" comments posted by accounts with no tie to the
// repository, and tells the maintainers. Driven by
// .github/workflows/hide-lure-comments.yml.
//
// The text of a comment is only ever read and pattern-matched here. It is never
// executed, interpolated into a shell, or echoed back into the notice.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Accounts GitHub ties to the repository. Everyone else (NONE, FIRST_TIMER,
// FIRST_TIME_CONTRIBUTOR, MANNEQUIN, or a value we do not know) is checked.
const ASSOCIATED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR']);

// The one download-and-run command that is normal to paste into a support
// thread: Docker's own installer, in exactly this form. It is removed from the
// text before matching, so anything else on the same line is still checked. A
// URL is never trusted by its host or path alone: a comment, a second command
// or userinfo can sit next to an allowed URL, and GitHub serves any fork's
// commits under the parent repository's path.
const ALLOWED_COMMANDS = [
  /\b(?:sudo\s+)?curl\s+(?:-[A-Za-z]+\s+)*https:\/\/get\.docker\.com\/?\s*\|\s*(?:sudo\s+)?(?:ba)?sh\b(?![\w.-])/gu,
];

function withoutAllowedCommands(text) {
  return ALLOWED_COMMANDS.reduce((out, re) => out.replace(re, ' '), text);
}

const PS_RUN = /\b(?:iex|invoke-expression)\b/iu;
const PS_FETCH = /\b(?:irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring|downloadfile|start-bitstransfer)\b/iu;
const PIPE_TO_SHELL = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/iu;
const SHELL_SUBSTITUTION = /\b(?:ba|z|da|k)?sh\b\s+(?:-c\s+["']?\$\(|<\()\s*(?:curl|wget)\b/iu;

// Checked per line, after the allowed commands are removed.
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
  const checked = withoutAllowedCommands(text);
  for (const line of checked.split(/\r?\n/u)) {
    for (const { rule, test } of LINE_RULES) {
      if (test(line)) return { rule };
    }
  }
  if (powershellPairAcrossLines(checked)) return { rule: 'powershell-download-and-run' };
  if (ARCHIVE_LINK.test(checked) && ARCHIVE_PASSWORD.test(checked)) return { rule: 'password-archive' };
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

const MINIMIZE = 'mutation($id:ID!){minimizeComment(input:{subjectId:$id,classifier:SPAM}){minimizedComment{isMinimized}}}';
const ADD_COMMENT = 'mutation($id:ID!,$body:String!){addComment(input:{subjectId:$id,body:$body}){clientMutationId}}';
const ADD_DISCUSSION_COMMENT = 'mutation($id:ID!,$body:String!){addDiscussionComment(input:{discussionId:$id,body:$body}){clientMutationId}}';

function noticeBody({ hidden, kind, notify }) {
  const what = kind === 'comment' ? 'A comment here' : 'The text that opens this thread';
  const state = hidden
    ? `${what} was hidden automatically.`
    : `${what} could not be hidden automatically and needs a maintainer.`;
  const cc = notify.length > 0 ? `\n\ncc ${notify.map((login) => `@${login}`).join(' ')}` : '';
  return [
    `**Do not run it.** ${state} It told readers to download and run something on their computer.`,
    '',
    'Breeze maintainers never ask you to paste a command that downloads and runs code from another site. If you already ran it, treat that computer as compromised.',
    '',
    'If this was hidden by mistake, a maintainer will restore it.',
  ].join('\n') + cc;
}

export async function handleEvent({ eventName, payload, graphql, notify = [], log = console }) {
  const item = subjectFromEvent(eventName, payload);
  if (!item) return { action: 'skipped', reason: 'unsupported-event' };
  if (item.userType === 'Bot') return { action: 'skipped', reason: 'bot' };
  if (ASSOCIATED.has(item.association)) return { action: 'skipped', reason: 'associated' };

  const hit = findLure(item.body);
  if (!hit) return { action: 'skipped', reason: 'no-match' };

  let errors = 0;
  let hidden = false;
  if (item.kind === 'comment') {
    try {
      await graphql(MINIMIZE, { id: item.nodeId });
      hidden = true;
    } catch (err) {
      errors += 1;
      log.warn(`could not hide ${item.nodeId} on #${item.number}: ${err.message}`);
    }
  }
  try {
    await graphql(item.threadKind === 'discussion' ? ADD_DISCUSSION_COMMENT : ADD_COMMENT, {
      id: item.threadId,
      body: noticeBody({ hidden, kind: item.kind, notify }),
    });
  } catch (err) {
    errors += 1;
    log.warn(`could not post the notice on #${item.number}: ${err.message}`);
  }
  log.info(`#${item.number} ${item.kind} by ${item.login}: rule=${hit.rule} hidden=${hidden}`);
  return { action: hidden ? 'hidden' : 'flagged', rule: hit.rule, errors };
}

async function main() {
  const token = process.env.GH_TOKEN;
  const eventName = process.env.GITHUB_EVENT_NAME;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!token || !eventName || !eventPath) throw new Error('GH_TOKEN, GITHUB_EVENT_NAME and GITHUB_EVENT_PATH are required');
  const payload = JSON.parse(readFileSync(eventPath, 'utf8'));
  const notify = (process.env.LURE_NOTIFY ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const graphql = async (query, variables) => {
    const res = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.errors?.length) {
      throw new Error(`HTTP ${res.status} ${body.errors?.map((e) => e.message).join('; ') ?? ''}`.trim());
    }
    return body.data;
  };
  const result = await handleEvent({
    eventName,
    payload,
    graphql,
    notify,
    log: { info: (m) => console.log(m), warn: (m) => console.log(`::warning::${m}`) },
  });
  console.log(`action=${result.action}${result.rule ? ` rule=${result.rule}` : ''}${result.reason ? ` reason=${result.reason}` : ''}`);
  // A lure we matched but could not hide or flag must show as a red run.
  if (result.errors > 0) process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
