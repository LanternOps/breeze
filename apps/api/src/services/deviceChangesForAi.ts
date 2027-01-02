/**
 * Device changes as an AI reader shows them.
 *
 * A scheduled task and a startup item carry the command they run, and the
 * agent names a cron job after a word of its command. AI readers show the
 * program of a command and nothing after it, by the same rules as the startup
 * item tools (startupItemsForAi.ts). Every other change type holds no command
 * and is passed on as it is.
 */
import { shellProgram, startupItemName, startupItemPath, windowsProgram } from './startupItemsForAi';

interface StoredChange {
  changeType: unknown;
  subject: string;
  beforeValue?: unknown;
  afterValue?: unknown;
  details?: unknown;
}
type Value = Record<string, unknown>;

const NOT_SHOWN = '[not shown]';
/** How the agent writes where a cron job is: the file and the line. */
const CRON_LINE = /^(?:\/.*|user-crontab):\d+$/s;
const TIMER = /\.timer$/;
const UNIT = /^[\w@.\\-]+\.(?:service|target|socket|path|mount)$/;
/** One of the five fields of a cron schedule. */
const CRON_FIELD = '(?:[\\d*~][\\d*~,/#-]*|[a-z]{3}(?:#\\d)?(?:[-,][a-z]{3}(?:#\\d)?)*)';
const CRON_SCHEDULE = new RegExp(`^(?:@[a-z]+|${CRON_FIELD}(?: ${CRON_FIELD}){4})$`, 'i');

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const isValue = (value: unknown): value is Value => value !== null && typeof value === 'object' && !Array.isArray(value);
const orNotShown = (shown: string, stored: unknown): string => shown || (text(stored) ? NOT_SHOWN : '');
/** The value with its command shown by the program, and a word to the model when there was more to it. */
function withProgram(value: Value, key: 'command' | 'path', program: string): Value {
  const shortened = program !== '' && program !== text(value[key]).replace(/^"([^"]*)"$/, '$1');
  return { ...value, [key]: orNotShown(program, value[key]), ...(shortened ? { commandShortened: true } : {}) };
}

/**
 * The agent reads any crontab line of six words as a job, so a line with
 * something else for a schedule shows nothing. It sends a removed job without
 * the schedule; that one shows a program only by its full path or its script.
 */
const isCronJob = (value: Value): boolean => !('schedule' in value) || CRON_SCHEDULE.test(text(value.schedule));
const cronProgram = (value: Value) =>
  isCronJob(value) ? shellProgram(text(value.command), !('schedule' in value)) : { program: '', script: '', name: '' };

function taskProgram(value: Value): string {
  const command = text(value.command);
  if (CRON_LINE.test(text(value.path))) {
    const { program, script } = cronProgram(value);
    return `${program}${script && ` ${script}`}`;
  }
  return TIMER.test(text(value.path)) ? (UNIT.exec(command)?.[0] ?? '') : windowsProgram(command);
}

function taskValue(value: Value): Value {
  const shown = 'command' in value ? withProgram(value, 'command', taskProgram(value)) : { ...value };
  if (CRON_LINE.test(text(value.path)) && !isCronJob(value)) shown.schedule = orNotShown('', value.schedule);
  return shown;
}

function taskName(subject: string, value: Value): string {
  const path = text(value.path);
  if (!CRON_LINE.test(path)) return subject;
  return cronProgram(value).name || `cron job (${path})`;
}

function startupValue(value: Value): Value {
  if (!('path' in value)) return value;
  const path = value.type === 'cron' && CRON_LINE.test(text(value.path)) ? text(value.path) : startupItemPath(value.type, value.path);
  return withProgram(value, 'path', path);
}

function startupName(subject: string, value: Value): string {
  const path = text(value.path);
  // The value has the line of a cron job and not its command, so the name may be any word of it.
  return value.type === 'cron' && CRON_LINE.test(path) ? `cron job (${path})` : startupItemName(value.type, subject, path);
}

const KINDS = {
  scheduled_task: { command: 'command', valueOf: taskValue, nameOf: taskName },
  startup: { command: 'path', valueOf: startupValue, nameOf: startupName },
} as const;

/** The change with a scheduled task or startup item in it shown by its program. */
export function deviceChangeForAi<T extends StoredChange>(row: T): T {
  const kind = row.changeType === 'scheduled_task' || row.changeType === 'startup' ? KINDS[row.changeType] : null;
  if (!kind) return row;
  const shape = (value: unknown): unknown => (isValue(value) ? kind.valueOf(value) : value == null ? value : NOT_SHOWN);
  const before = shape(row.beforeValue);
  const after = shape(row.afterValue);
  // Without this a change in the part that is not shown would look like no change.
  if (isValue(row.beforeValue) && isValue(row.afterValue) && isValue(before) && isValue(after)) {
    const [old, now] = [row.beforeValue, row.afterValue];
    if ([kind.command, 'schedule'].some((key) => old[key] !== now[key] && before[key] === after[key])) after.commandChanged = true;
  }
  const stored = [row.afterValue, row.beforeValue].find(isValue) ?? {};
  return { ...row, subject: kind.nameOf(row.subject, stored), beforeValue: before, afterValue: after, details: shape(row.details) };
}
