import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { memoryBlockSubjectText, type MemoryBlockDto } from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** Keys that name a record or a clause for the program: `device:<uuid>:reboot:<hash>`, `concern:<kind>:<id>`, `instruction:<hash>`, `nudge_feedback:<kind>:<severity>`. */
const INTERNAL_KEY = new RegExp(`^(device|concern|instruction|nudge_feedback):|${UUID}`, 'i');
const DEVICE_KEY = new RegExp(`^(?:concern:)?device:(${UUID})(?::|$)`, 'i');
const WORK_KEY = /^work:\d{4}-\d{2}-\d{2}:(.+)$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** Ids for the program. The device is a link beside the subject. */
const INTERNAL_FIELDS: ReadonlySet<string> = new Set(['instructionId', 'deviceId', 'sourceMessageId', 'captureId', 'concernId']);
const FIELDS: ReadonlySet<string> = new Set([
  'text', 'said', 'summary', 'outcome', 'severity', 'resolvedBy', 'condition', 'until', 'effect', 'verb', 'targetLabels', 'evidence', 'useful', 'note',
]);
const EFFECTS: ReadonlySet<unknown> = new Set(['deny', 'prefer', 'require']);
const VERBS: ReadonlySet<unknown> = new Set(['reboot', 'shutdown', 'run_script', 'patch_install', 'any_change']);
const SEVERITIES: ReadonlySet<unknown> = new Set(['info', 'low', 'medium', 'high']);

const words = (key: string): string => {
  const spaced = key.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
};

const textOf = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/** What a memory is about, in words; null when it has none (the page then names its type). Never an internal key. */
export function memorySubject(block: MemoryBlockDto): string | null {
  if (block.blockType === 'standing_instruction') return memoryBlockSubjectText(block);
  const content = block.content ?? {};
  const work = WORK_KEY.exec(block.subjectKey)?.[1];
  if (work) return words(work);
  if (block.blockType !== 'concern_outcome' && !INTERNAL_KEY.test(block.subjectKey)) return block.subjectKey;
  return textOf(content.summary) ?? textOf(content.text) ?? textOf(content.said);
}

/** The device a memory is about, from its content or its key. */
export function memoryDeviceId(block: MemoryBlockDto): string | null {
  return textOf(block.content?.deviceId) ?? DEVICE_KEY.exec(block.subjectKey)?.[1] ?? null;
}

const RECORD_ID = new RegExp(`^${UUID}$`, 'i');
/** Nothing to read: no value, or only the id of a record. */
const isEmpty = (value: unknown): boolean =>
  value === null || value === undefined || value === ''
  || (typeof value === 'string' && RECORD_ID.test(value))
  || (typeof value === 'object' && Object.values(value).every(isEmpty));

/**
 * What a memory holds, as labels and values. All of it is text that a person or
 * a model wrote: it is never interpreted, linked or drawn as markup.
 */
export function MemoryContent({ content, testId }: { content: Record<string, unknown>; testId?: string }): JSX.Element {
  const { t } = useTranslation('settings');
  const fields = Object.entries(content ?? {}).filter(([key, value]) => !INTERNAL_FIELDS.has(key) && !isEmpty(value));

  const valueOf = (key: string, value: unknown): string => {
    if (key === 'effect' && EFFECTS.has(value)) return t(/* i18n-dynamic */ `wispMemory.effectValue.${String(value)}`);
    if (key === 'verb' && VERBS.has(value)) return t(/* i18n-dynamic */ `wispMemory.verbValue.${String(value)}`);
    if (key === 'severity' && SEVERITIES.has(value)) return t(/* i18n-dynamic */ `wispMemory.severityValue.${String(value)}`);
    if (key === 'resolvedBy' && value === 'wisp') return 'Wisp';
    if (typeof value === 'boolean') return t(/* i18n-dynamic */ value ? 'common:labels.yes' : 'common:labels.no');
    if (typeof value === 'string' && ISO_TIME.test(value) && !Number.isNaN(Date.parse(value))) return formatDateTime(value);
    return String(value);
  };
  const draw = (key: string, value: unknown): JSX.Element | string => {
    if (Array.isArray(value)) {
      const items = value.filter((item) => !isEmpty(item));
      if (items.every((item) => typeof item !== 'object')) return items.map((item) => valueOf(key, item)).join(', ');
      return <ul className="space-y-1">{items.map((item, i) => <li key={i}>{draw(key, item)}</li>)}</ul>;
    }
    if (typeof value === 'object' && value !== null) return <MemoryContent content={value as Record<string, unknown>} />;
    return valueOf(key, value);
  };

  if (fields.length === 0) {
    return <p data-testid={testId} className="mt-2 text-xs text-muted-foreground">{t('wispMemory.noDetails')}</p>;
  }
  return (
    <dl data-testid={testId} className="mt-2 max-h-64 max-w-md space-y-1.5 overflow-auto rounded bg-muted/50 p-2 text-xs">
      {fields.map(([key, value]) => (
        <div key={key}>
          <dt className="font-medium text-muted-foreground">
            {FIELDS.has(key) ? t(/* i18n-dynamic */ `wispMemory.field.${key}`) : words(key)}
          </dt>
          <dd className="whitespace-pre-wrap break-words">{draw(key, value)}</dd>
        </div>
      ))}
    </dl>
  );
}
