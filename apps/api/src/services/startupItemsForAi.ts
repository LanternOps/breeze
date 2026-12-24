/**
 * Startup items as an AI tool shows them.
 *
 * A stored item's `path` is what the operating system registered: a file or a
 * unit for some types, a whole command for services, run keys and cron jobs.
 * AI tools show the program of a command and nothing after it, and show the id
 * as a key, because the stored `itemId` is built from the path
 * (startupItems.ts). A command whose program cannot be told apart for certain
 * is shown without a path: the readers below accept known forms, and never try
 * to recognise what an argument looks like.
 *
 * The stored item is what goes to the agent, so nothing here changes what a
 * disable or enable acts on.
 */
import { hmacFingerprint } from './secretCrypto';
import type { BootStartupItemWithId, StartupItemResolveResult, StartupItemSelector } from './startupItems';

/** Types whose path is a file or a unit name. Any other type is read as a command. */
const FILE_TYPES: ReadonlySet<unknown> = new Set(['startup_folder', 'login_item', 'launch_agent', 'launch_daemon', 'systemd', 'init_d']);
export const UNNAMED = 'unnamed startup item';
/** A name that starts like a path, or has a URL, an assignment or a switch with a value in it. */
const NAME_IS_COMMAND = /^["'%\\/~$]|^[a-z]:[\\/]|:\/\/|\w=\S|\s(?:--?\w[\w-]*|\/\w+)(?:[:=]|\s+\S)/i;

const PROGRAM_THEN_MORE = /\.(?:exe|com|bat|cmd|ps1|vbs|js|jar|py|sh)["']?\s/i;
const PROGRAM_FILE = /\.(?:exe|com|bat|cmd|sys|dll|ps1|vbs|js|jar|scr|msc)$/i;
/** What a Windows path may start with: a drive, a share, a variable, or a system prefix. */
const WINDOWS_ROOT = /^(?:\\\?\?\\)?(?:[a-z]:|%[\w()]+%|\\systemroot|\\\\[\w.$-]+)(?=[\\/])/i;
const WINDOWS_PART = /^[^\\/:*?"<>|;&@=,\t]+$/;
/** The folders with a space that Windows and Office create; any other space ends an unquoted path. */
const UNQUOTED = new RegExp(`^(?:${[
  String.raw`(?:[a-z]:[\\/]Program Files(?: \(x86\))?|%ProgramFiles(?:\(x86\))?%)[\\/](?:Common Files[\\/](?:Microsoft Shared[\\/])?|(?:Microsoft Office|Windows Defender)[\\/])?`,
  String.raw`(?:[a-z]:[\\/]ProgramData|%ProgramData%)[\\/]Microsoft[\\/]Windows Defender[\\/]`,
].join('|')})?\\S*`, 'i');
const UNIX_PROGRAM = /^(?:~\/|\$HOME\/|\/)?(?:[\w.+-]+\/)*[\w.+-]+$/;
const UNIX_INTERPRETER = /^(?:\/(?:[\w.+-]+\/)*)?(?:python[\d.]*|php[\d.]*|bash|dash|zsh|sh|perl|ruby|node)$/;
const UNIX_SCRIPT = /^(?:~\/|\$HOME\/|\/)(?:[\w.+-]+\/)*[\w.+-]+\.(?:py|sh|pl|rb|js|php)$/;
/** Words that a shell line starts with and that say nothing of what it runs. */
const SHELL_WORD = /^(?:\.|cd|test|source|export|set|if|for|while|eval)$/;
/** What may stand before the program in a shell line: a wait, or a variable set to one plain word. */
const BEFORE_PROGRAM = /^(?:sleep\s+\d+[smhd]?\s*(?:&&|;)|\w+=[^\s"'`\\$();&|<>]*(?=\s))\s*/;

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const same = (value: unknown): string => text(value).toLowerCase().replace(/\\/g, '/').replace(/\s+/g, ' ');
const lastPart = (path: string): string => path.split(/[\\/]/).pop()!;

/** The program of a Windows command; '' when it is not certain. */
export function windowsProgram(command: string): string {
  const quoted = /^"([^"]*)"/.exec(command)?.[1];
  const candidate = quoted ?? (command.startsWith('"') ? '' : UNQUOTED.exec(command)![0]).replace(/[,;].*$/s, '');
  // A bare name: rundll32.exe, or java with something after it.
  if (/^[\w.-]+$/.test(candidate)) return PROGRAM_FILE.test(candidate) || candidate.length < command.length ? candidate : '';
  const root = WINDOWS_ROOT.exec(candidate)?.[0];
  if (!root) return '';
  const parts = candidate.slice(root.length + 1).split(/[\\/]/);
  const file = parts.pop()!;
  const known = parts.every((part) => WINDOWS_PART.test(part) && !PROGRAM_FILE.test(part))
    && WINDOWS_PART.test(file) && PROGRAM_FILE.test(file)
    // In quotes, "agent.bin x\\y.dll" is a command, not a folder and a file.
    && !/\.\w+\s/.test(candidate);
  return known ? candidate : '';
}

/**
 * The program of a shell line, and the script it runs when it is an
 * interpreter; '' when not certain. With `rootedOnly`, and after a variable, a
 * bare word is not enough: it may be the rest of a value nobody quoted.
 */
export function shellProgram(command: string, rootedOnly = false): { program: string; script: string; name: string } {
  let line = command.trim();
  for (let before = BEFORE_PROGRAM.exec(line); before; before = BEFORE_PROGRAM.exec(line)) {
    rootedOnly ||= before[0].includes('=');
    line = line.slice(before[0].length);
  }
  const [program = '', next = ''] = line.split(/\s+/);
  const script = UNIX_INTERPRETER.test(program) && UNIX_SCRIPT.test(next) ? next : '';
  if (!UNIX_PROGRAM.test(program) || SHELL_WORD.test(program) || (rootedOnly && !script && !/^[~$/]/.test(program))) return { program: '', script: '', name: '' };
  return { program, script, name: lastPart(script || program) };
}

/** The agent reports a cron job as "<file>: <command>"; a line of /etc/crontab names its user first. */
function cronJob(path: string): { file: string; program: string; script: string; name: string } {
  const [, file = '', command = ''] = /^(\/[^\s:]+): (.*)$/s.exec(path) ?? [];
  const user = file === '/etc/crontab' ? /^\s*[\w.-]+\s+/.exec(command)?.[0] : '';
  return { file, ...shellProgram(user === undefined ? '' : command.slice(user.length)) };
}

/** The item's path without a command's arguments; '' when no program can be told apart. */
export function startupItemPath(type: unknown, path: unknown): string {
  const value = text(path);
  if (FILE_TYPES.has(type)) return value;
  if (type !== 'cron') return windowsProgram(value);
  const { file, program, script } = cronJob(value);
  return program ? `${file}: ${program}${script && ` ${script}`}` : file;
}

/**
 * The item's name. A cron job has none of its own (the agent takes a word of
 * the command), so it goes by its program or script; an item whose name is a
 * command goes by its program.
 */
export function startupItemName(type: unknown, name: unknown, path: unknown): string {
  const value = text(name);
  if (FILE_TYPES.has(type)) return value || UNNAMED;
  if (type === 'cron') return cronJob(text(path)).name || UNNAMED;
  const isCommand = !value || same(value) === same(path) || NAME_IS_COMMAND.test(value) || PROGRAM_THEN_MORE.test(value);
  return isCommand ? windowsProgram(value || text(path)) || UNNAMED : value;
}

/** The same key `exportKey` gives the item in a dataset export, so the two join. */
const startupItemKey = (orgId: string, itemId: string): string => hmacFingerprint(`${orgId}\0${itemId}`).split(':').pop()!.slice(0, 32);

export function startupItemForAi(orgId: string, item: BootStartupItemWithId) {
  return {
    itemId: startupItemKey(orgId, item.itemId),
    name: startupItemName(item.type, item.name, item.path),
    type: item.type,
    path: startupItemPath(item.type, item.path),
    enabled: item.enabled,
  };
}

/**
 * The stored item a tool call names, by what the call says about it. The
 * approval shows the name, type and path of the call and an id tells a person
 * nothing, so an id is only a check: it never picks between items that the
 * rest of the call does not tell apart, and never overrules it. Whether an
 * item is on does not tell it apart either: the list is from the last boot.
 */
export function resolveStartupItemForAi(
  orgId: string,
  items: BootStartupItemWithId[],
  selector: StartupItemSelector,
): StartupItemResolveResult {
  const shown = items.map((item) => ({ item, as: startupItemForAi(orgId, item) }));
  let matching = shown.filter(({ item, as }) =>
    (!selector.itemName || same(as.name) === same(selector.itemName))
    && (!selector.itemType || same(as.type) === same(selector.itemType))
    // The stored path too: a call from before items were shown this way.
    && (!selector.itemPath || same(as.path) === same(selector.itemPath) || same(item.path) === same(selector.itemPath)));
  // An empty path beside an id means an item shown without one. On its own it
  // may be a field that was filled in with nothing.
  if (selector.itemId && selector.itemPath === '' && matching.length > 1) matching = matching.filter(({ as }) => as.path === '');

  if (selector.itemId) {
    const id = same(selector.itemId);
    const named = shown.find(({ item, as }) => as.itemId === id || same(item.itemId) === id);
    if (!named) return { error: 'Startup item not found.' };
    if (!matching.includes(named)) return { error: 'The itemId belongs to another startup item than the one named beside it.' };
  }
  if (matching.length === 0) return { error: 'Startup item not found.' };
  if (matching.length === 1) return { item: matching[0]!.item };
  const looks = new Set(matching.map(({ as }) => `${same(as.type)}\n${same(as.path)}`));
  return {
    error: looks.size === matching.length
      ? 'More than one startup item has this name. Give itemType and itemPath too (for one shown without a path: an empty itemPath and its itemId).'
      : 'More than one startup item has this name and program. They cannot be told apart here, so change this one on the device itself.',
    candidates: matching.map(({ item }) => item),
  };
}

const plain = (value: string): string => value.replace(/[\\"']/g, '').toLowerCase();

/** An agent's error about an item, or null when it repeats a part of the item that is not shown. */
export function startupItemErrorForAi(item: BootStartupItemWithId, error: string): string | null {
  const path = startupItemPath(item.type, item.path);
  const shown = plain(`${startupItemName(item.type, item.name, item.path)} ${path}`);
  const said = plain(error);
  // The agent's own wording when it repeats a whole command, and the command itself.
  if (said.includes('for command') || (plain(path) !== plain(item.path) && item.path && said.includes(plain(item.path)))) return null;
  const hidden = `${plain(item.path)} ${plain(item.name)}`.split(/[\s,;=]+/).filter((word) => word.length > 2 && !shown.includes(word));
  // The start of a word is enough: an agent may cut a long message.
  return hidden.some((word) => said.includes(word.slice(0, 6))) ? null : error;
}

/** An id from before items were shown by key: the type, a bar, and the path. */
const STORED_ID = /^([a-z_]+)\|(.*)$/is;

/** The details of an audit row, with a startup item anywhere in them shown the same way. */
export function auditDetailsForAi(details: unknown): unknown {
  if (Array.isArray(details)) return details.map(auditDetailsForAi);
  if (details === null || typeof details !== 'object') return details;
  const row: Record<string, unknown> = {};
  const { itemName, itemId, ...item } = details as Record<string, unknown>;
  const [, idType, idPath] = STORED_ID.exec(text(itemId)) ?? [];
  const hasPath = typeof item.itemPath === 'string';
  const itemType = item.itemType ?? idType;
  const itemPath = hasPath ? item.itemPath : idPath;
  for (const [key, value] of Object.entries(details)) {
    if (key === 'itemId' && (hasPath || idType)) continue;
    if (key === 'itemPath' && hasPath) row[key] = startupItemPath(itemType, value);
    else if (key === 'itemName' && itemPath !== undefined) row[key] = startupItemName(itemType, itemName, itemPath);
    else row[key] = auditDetailsForAi(value);
  }
  return row;
}
