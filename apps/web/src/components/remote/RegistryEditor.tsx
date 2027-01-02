import { useState, useCallback, useEffect, useId, useMemo, useRef, type ReactNode, type RefObject } from 'react';
import {
  FolderClosed,
  FolderOpen,
  ChevronRight,
  ChevronDown,
  Search,
  RefreshCw,
  Plus,
  Trash2,
  Edit3,
  Loader2,
  X,
  AlertCircle,
  Database,
  Type,
  Hash,
  Binary,
  List,
  FileText,
  Copy,
  Save
} from 'lucide-react';
import { cn, paddingLeftPxClass } from '@/lib/utils';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';
import { ActionError } from '@/lib/runAction';
import { usePermissions } from '@/lib/permissions';
import { UnverifiedOperationError } from './fileOperations';
import { formatRegistryNumber, parseRegistryNumber, registryNumberBits } from './registryNumbers';
import { SortableTh } from '@/components/shared/SortableTh';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { useDiscardGuard } from '@/components/settings/useDiscardGuard';
import { Dialog } from '@/components/shared/Dialog';
import { useListFocus } from '@/components/shared/list/useListFocus';
import { useRetrying } from './useRetrying';
import { STICKY_TABLE_HEAD_ON_PAGE } from '@/components/shared/stickyTableHead';

// ============================================================================
// Types
// ============================================================================

export type RegistryValueType =
  | 'REG_SZ'
  | 'REG_DWORD'
  | 'REG_BINARY'
  | 'REG_MULTI_SZ'
  | 'REG_EXPAND_SZ'
  | 'REG_QWORD';

export type RegistryValue = {
  name: string;
  type: RegistryValueType;
  data: string | number | string[] | Uint8Array;
  /** REG_QWORD: the exact decimal digits; null when they were lost on the way. */
  dataText?: string | null;
  /** False when the device did not send the whole value: writing it back would change it. */
  exact?: boolean;
};

/**
 * The value an edit or a delete started from, or null when there must be none.
 * The device is asked again before anything is changed.
 */
export type RegistryExpectedValue = { type: RegistryValueType; data: unknown };

/** A value that was not read whole can be deleted too: `exact` says which one it was. */
export type RegistryShownValue = RegistryExpectedValue & { exact: boolean };

/** What the device listed. `truncated`: the key holds more. */
export type RegistryListing<T> = { items: T[]; truncated: boolean };

export type RegistryKey = {
  name: string;
  path: string;
  hasChildren: boolean;
};

export type RegistryHive = {
  name: string;
  shortName: string;
  path: string;
};

export type RegistryEditorProps = {
  deviceId: string;
  deviceName?: string;
  initialPath?: string;
  onNavigate?: (hive: string, path: string) => void;
  onGetKeys?: (hive: string, path: string) => Promise<RegistryListing<RegistryKey>>;
  onGetValues?: (hive: string, path: string) => Promise<RegistryListing<RegistryValue>>;
  onSetValue?: (hive: string, path: string, name: string, type: RegistryValueType, data: unknown, expected: RegistryExpectedValue | null) => Promise<void>;
  onDeleteValue?: (hive: string, path: string, name: string, expected: RegistryShownValue) => Promise<void>;
  onCreateKey?: (hive: string, path: string) => Promise<void>;
  onDeleteKey?: (hive: string, path: string) => Promise<void>;
  className?: string;
};

// ============================================================================
// Constants
// ============================================================================

const REGISTRY_HIVES: RegistryHive[] = [
  { name: 'HKEY_LOCAL_MACHINE', shortName: 'HKLM', path: 'HKEY_LOCAL_MACHINE' },
  { name: 'HKEY_CURRENT_USER', shortName: 'HKCU', path: 'HKEY_CURRENT_USER' },
  { name: 'HKEY_CLASSES_ROOT', shortName: 'HKCR', path: 'HKEY_CLASSES_ROOT' },
  { name: 'HKEY_USERS', shortName: 'HKU', path: 'HKEY_USERS' },
  { name: 'HKEY_CURRENT_CONFIG', shortName: 'HKCC', path: 'HKEY_CURRENT_CONFIG' },
];

const VALUE_TYPE_CONFIG: Record<RegistryValueType, { icon: typeof Type; color: string; label: string }> = {
  REG_SZ: { icon: Type, color: 'text-blue-500', label: 'String' },
  REG_EXPAND_SZ: { icon: FileText, color: 'text-cyan-500', label: 'Expandable String' },
  REG_DWORD: { icon: Hash, color: 'text-green-500', label: 'DWORD (32-bit)' },
  REG_QWORD: { icon: Hash, color: 'text-emerald-500', label: 'QWORD (64-bit)' },
  REG_BINARY: { icon: Binary, color: 'text-purple-500', label: 'Binary' },
  REG_MULTI_SZ: { icon: List, color: 'text-orange-500', label: 'Multi-String' },
};

// ============================================================================
// Helper Functions
// ============================================================================

function formatBinaryData(data: Uint8Array | number[]): string {
  const bytes = data instanceof Uint8Array ? Array.from(data) : data;
  return bytes.map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

/** Null for anything but whole bytes: a wrong character must not be saved as some other byte. */
function parseBinaryData(hex: string): Uint8Array | null {
  const cleaned = hex.replace(/\s+/g, '');
  if (!/^([0-9a-f]{2})*$/i.test(cleaned)) return null;
  return new Uint8Array((cleaned.match(/../g) ?? []).map((byte) => parseInt(byte, 16)));
}

/** A DWORD or QWORD as the device holds it, or null when that is not known. */
function numberOf(value: RegistryValue): bigint | null {
  if (value.type === 'REG_QWORD') {
    return typeof value.dataText === 'string' ? parseRegistryNumber(value.dataText, false, 'REG_QWORD') : null;
  }
  return value.type === 'REG_DWORD' ? parseRegistryNumber(String(value.data), false, 'REG_DWORD') : null;
}

function wasReadExactly(value: RegistryValue): boolean {
  if (value.exact === false || !(value.type in VALUE_TYPE_CONFIG)) return false;
  // A list is whole only when the agent said so: older agents drop its empty entries unseen.
  if (value.type === 'REG_MULTI_SZ' && value.exact !== true) return false;
  return (value.type !== 'REG_QWORD' && value.type !== 'REG_DWORD') || numberOf(value) !== null;
}

/** The value as the device is asked about it before a change. */
const expectedOf = (value: RegistryValue): RegistryExpectedValue =>
  ({ type: value.type, data: value.type === 'REG_QWORD' ? value.dataText ?? value.data : value.data });

/** Registry names are the same whatever their case. */
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The API's codes for "the device holds something else than you saw; nothing was changed". */
const CONFLICT_CODES: ReadonlySet<string> = new Set(['registry_value_changed', 'registry_value_exists', 'registry_list_not_exact', 'registry_value_not_exact', 'registry_key_exists']);

/** The entries of a list, one a line; null when one is blank or has white space around it. */
function parseListEntries(text: string): string[] | null {
  if (text === '') return [];
  const entries = text.replace(/\n$/, '').split('\n');
  return entries.every((entry) => entry !== '' && entry === entry.trim()) ? entries : null;
}

/** The one kind of line break a text uses ('' for none), or null when it mixes them. */
function lineBreakOf(text: string): string | null {
  const kinds = new Set(text.match(/\r\n|\r|\n/g) ?? []);
  return kinds.size > 1 ? null : [...kinds][0] ?? '';
}

/** False when the dialog would lose part of the value: mixed line breaks, or lines within an entry. */
function fitsTheDialog(value: RegistryValue): boolean {
  if (value.type === 'REG_SZ' || value.type === 'REG_EXPAND_SZ') return lineBreakOf(String(value.data)) !== null;
  if (value.type === 'REG_MULTI_SZ') return (value.data as string[]).every((entry) => entry !== '' && !/[\r\n]/.test(entry));
  return true;
}

function formatValueData(value: RegistryValue): string {
  if (value.type === 'REG_BINARY') {
    const bytes = value.data as Uint8Array | number[];
    return formatBinaryData(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  }
  if (value.type === 'REG_MULTI_SZ') {
    return (value.data as string[]).join(', ');
  }
  if (value.type === 'REG_DWORD' || value.type === 'REG_QWORD') {
    const number = numberOf(value);
    return number === null ? '' : formatRegistryNumber(number, value.type);
  }
  return String(value.data);
}

const pathOf = (hive: string, path: string) => (path ? `${hive}\\${path}` : hive);

// ============================================================================
// Tree Node Component
// ============================================================================

type TreeNodeProps = {
  hive?: RegistryHive;
  keyData?: RegistryKey;
  level: number;
  expandedKeys: Set<string>;
  selectedPath: string;
  loadingPath: string | null;
  keyCache: Record<string, RegistryListing<RegistryKey>>;
  onToggle: (path: string) => void;
  onSelect: (hive: string, path: string) => void;
  currentHive: string;
};

function TreeNode({
  hive,
  keyData,
  level,
  expandedKeys,
  selectedPath,
  loadingPath,
  keyCache,
  onToggle,
  onSelect,
  currentHive,
}: TreeNodeProps) {
  const { t } = useTranslation('remote');
  const path = hive ? hive.path : keyData?.path || '';
  const name = hive ? hive.name : keyData?.name || '';
  const fullPath = hive ? hive.path : currentHive + '\\' + path;
  const hasChildren = hive ? true : keyData?.hasChildren ?? false;
  const isExpanded = expandedKeys.has(fullPath);
  const isSelected = selectedPath === fullPath;
  const isLoading = loadingPath === fullPath;
  const children = keyCache[fullPath]?.items ?? [];

  const handleToggle = (e: React.MouseEvent) => {
    e.stopPropagation();
    onToggle(fullPath);
  };

  const handleSelect = () => {
    const hiveName = hive ? hive.path : currentHive;
    const keyPath = hive ? '' : path;
    onSelect(hiveName, keyPath);
  };

  return (
    <li>
      <div
        className={cn(
          'flex items-center gap-1 py-1 px-2 cursor-pointer hover:bg-muted/60 rounded-sm text-sm',
          isSelected && 'bg-primary/10 text-primary',
          paddingLeftPxClass(level * 16 + 8)
        )}
        onClick={handleSelect}
      >
        {hasChildren ? (
          <button
            type="button"
            onClick={handleToggle}
            aria-expanded={isExpanded}
            aria-label={t('registryEditor.keysIn', { name })}
            className="flex shrink-0 h-4 w-4 items-center justify-center hover:bg-muted rounded"
          >
            {isLoading ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : isExpanded ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
          </button>
        ) : (
          <span className="w-4" />
        )}
        {isExpanded ? (
          <FolderOpen className="h-4 w-4 text-yellow-500" />
        ) : (
          <FolderClosed className="h-4 w-4 text-yellow-500" />
        )}
        <button
          type="button"
          aria-current={isSelected ? 'true' : undefined}
          onClick={(e) => {
            e.stopPropagation();
            handleSelect();
          }}
          className="min-w-0 truncate rounded-sm text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          {name}
          {hive && <span className="text-xs text-muted-foreground ml-1"> ({hive.shortName})</span>}
        </button>
      </div>
      {isExpanded && children.length > 0 && (
        <ul>
          {children.map((child) => (
            <TreeNode
              key={child.path}
              keyData={child}
              level={level + 1}
              expandedKeys={expandedKeys}
              selectedPath={selectedPath}
              loadingPath={loadingPath}
              keyCache={keyCache}
              onToggle={onToggle}
              onSelect={onSelect}
              currentHive={currentHive}
            />
          ))}
          {keyCache[fullPath]?.truncated && (
            <li data-testid="registry-keys-truncated" className={cn('py-1 pr-2 text-xs text-warning', paddingLeftPxClass((level + 1) * 16 + 8))}>
              {t('registryEditor.keysTruncated', { count: children.length })}
            </li>
          )}
        </ul>
      )}
    </li>
  );
}

// ============================================================================
// Windows: what the two forms share
// ============================================================================

const FIELD = 'w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring read-only:bg-muted disabled:opacity-50';

type Refusal = {
  message: string;
  /** A toast has said it already, so here it is only shown. */
  told: boolean;
};

const ERROR_BOX = 'rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive';

function RefusalBox({ refusal, className }: { refusal: Refusal | null; className?: string }) {
  if (!refusal) return null;
  return (
    <p
      role={refusal.told ? undefined : 'alert'}
      data-testid="registry-action-error"
      className={cn(ERROR_BOX, className)}
    >
      {refusal.message}
    </p>
  );
}

type FormWindowProps = {
  title: string;
  /** What is wrong with the input. */
  problem: string | null;
  problemId: string;
  refusal: Refusal | null;
  /** A write runs: the window stays, and nothing in it can be used until it has ended. */
  busy: boolean;
  /** Has the focus when the window opens. */
  startAt: RefObject<HTMLElement | null>;
  submitLabel: string;
  submitIcon: ReactNode;
  onSubmit: () => void;
  onClose: () => void;
  children: ReactNode;
};

/** Mount it to open it. */
function FormWindow({ title, problem, problemId, refusal, busy, startAt, submitLabel, submitIcon, onSubmit, onClose, children }: FormWindowProps) {
  const { t } = useTranslation('remote');
  const titleId = useId();
  // After the effect of `Dialog`, which notes where the focus was; it leaves a focus that is inside alone.
  useEffect(() => { startAt.current?.focus(); }, [startAt]);
  const close = () => { if (!busy) onClose(); };
  // `aria-disabled`, not `disabled`, which would drop the focus.
  const held = { 'aria-disabled': busy || undefined };

  return (
    // A text dragged to select it may end outside the window: that must not close it.
    <Dialog open onClose={close} dismissOnBackdrop={false} title={title} labelledBy={titleId} className="flex max-h-full flex-col">
      <div className="flex items-center justify-between border-b px-4 py-3">
        <h3 id={titleId} className="text-base font-semibold">{title}</h3>
        <button
          type="button"
          onClick={close}
          {...held}
          aria-label={t('common:actions.close')}
          className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <div className="min-h-0 overflow-y-auto p-4">
        {/* Always here, so that it is read out when its text comes. */}
        <div role="alert">
          {problem && (
            <p id={problemId} className={cn(ERROR_BOX, 'mb-4 flex items-center gap-2')}>
              <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              {problem}
            </p>
          )}
        </div>
        <RefusalBox refusal={refusal} className="mb-4" />
        <div className="space-y-4">{children}</div>
      </div>

      <div className="flex items-center justify-end gap-2 border-t bg-muted/20 px-4 py-3">
        <button
          type="button"
          onClick={close}
          {...held}
          className="rounded-md px-4 py-2 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          {t('common:actions.cancel')}
        </button>
        <button
          type="button"
          onClick={() => { if (!busy) onSubmit(); }}
          {...held}
          aria-busy={busy}
          className="flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : submitIcon}
          {submitLabel}
        </button>
      </div>
    </Dialog>
  );
}

// ============================================================================
// Value Editor Window
// ============================================================================

type ValueEditorProps = {
  /** Null for a new value. */
  value: RegistryValue | null;
  /** The base numbers are written in, kept from one value to the next. */
  isHex: boolean;
  onBaseChange: (isHex: boolean) => void;
  /** Names the open key has already. */
  takenNames: string[];
  busy: boolean;
  refusal: Refusal | null;
  onClose: () => void;
  onSave: (name: string, type: RegistryValueType, data: unknown) => void;
};

const isText = (type: RegistryValueType) => type === 'REG_SZ' || type === 'REG_EXPAND_SZ';
const isNumber = (type: RegistryValueType): type is 'REG_DWORD' | 'REG_QWORD' => type === 'REG_DWORD' || type === 'REG_QWORD';

/** What the field for its type shows when the value is opened. */
function fieldTextOf(value: RegistryValue, isHex: boolean): string {
  if (isText(value.type)) return String(value.data).replace(/\r\n|\r/g, '\n');
  // The window opens only for a value that was read exactly (`wasReadExactly`).
  if (isNumber(value.type)) return numberOf(value)?.toString(isHex ? 16 : 10) ?? '';
  if (value.type === 'REG_BINARY') return formatBinaryData(value.data as Uint8Array);
  return (value.data as string[]).join('\n');
}

function ValueEditor({ value, isHex, onBaseChange, takenNames, busy, refusal, onClose, onSave }: ValueEditorProps) {
  const { t } = useTranslation('remote');
  const id = useId();
  const isNew = value === null;
  const startText = value ? fieldTextOf(value, isHex) : '';
  const [name, setName] = useState(value?.name ?? '');
  const [type, setType] = useState<RegistryValueType>(value?.type ?? 'REG_SZ');
  const [stringValue, setStringValue] = useState(value && isText(value.type) ? startText : '');
  const [numberValue, setNumberValue] = useState(value && isNumber(value.type) ? startText : '0');
  const [binaryValue, setBinaryValue] = useState(value?.type === 'REG_BINARY' ? startText : '');
  const [multiValue, setMultiValue] = useState(value?.type === 'REG_MULTI_SZ' ? startText : '');
  // A text field changes every line break to \n. Saving puts the kind back that was read.
  const lineBreak = value && isText(value.type) ? lineBreakOf(String(value.data)) : '';
  const [error, setError] = useState<{ field: 'name' | 'data'; message: string } | null>(null);
  const [leaving, setLeaving] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const dataRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);

  /** Says what is wrong, and goes to the field it is in. */
  const refuse = (field: 'name' | 'data', message: string) => {
    setError({ field, message });
    (field === 'name' ? nameRef : dataRef).current?.focus();
  };
  const faulty = (field: 'name' | 'data') =>
    (error?.field === field ? { 'aria-invalid': true, 'aria-describedby': `${id}-problem` } : {});

  const isChanged = () => {
    if (value === null) return name !== '' || type !== 'REG_SZ' || stringValue !== '';
    if (isText(type)) return stringValue !== startText;
    // The same number in the other base is no change.
    if (isNumber(type)) return parseRegistryNumber(numberValue, isHex, type) !== numberOf(value);
    return (type === 'REG_BINARY' ? binaryValue : multiValue) !== startText;
  };

  const question = {
    title: t('registryEditor.unsaved.title'),
    message: isNew ? t('registryEditor.unsaved.messageNew') : t('registryEditor.unsaved.message', { name }),
    confirmLabel: t('registryEditor.unsaved.discard'),
  };
  // Only the page is held: closing has its own question below, whose No says "Keep editing".
  useDiscardGuard({ dirty: isChanged(), busy, onClose, question });

  const handleSave = () => {
    if (!name.trim() && isNew) {
      refuse('name', t('registryEditor.errors.valueNameRequired'));
      return;
    }
    if (isNew && takenNames.some((taken) => sameName(taken, name))) {
      refuse('name', t('registryEditor.errors.valueNameTaken', { name }));
      return;
    }

    let data: unknown;
    try {
      switch (type) {
        case 'REG_SZ':
        case 'REG_EXPAND_SZ':
          data = lineBreak ? stringValue.replace(/\n/g, lineBreak) : stringValue;
          break;
        case 'REG_DWORD':
        case 'REG_QWORD': {
          const number = parseRegistryNumber(numberValue, isHex, type);
          if (number === null) {
            refuse('data', t('registryEditor.errors.numberRange', { bits: registryNumberBits(type) }));
            return;
          }
          // As text: a JSON number cannot carry 64 bits.
          data = type === 'REG_QWORD' ? number.toString() : Number(number);
          break;
        }
        case 'REG_BINARY':
          data = parseBinaryData(binaryValue);
          if (data === null) {
            refuse('data', t('registryEditor.errors.invalidFormat'));
            return;
          }
          break;
        case 'REG_MULTI_SZ':
          data = parseListEntries(multiValue);
          if (data === null) {
            refuse('data', t('registryEditor.errors.listEntries'));
            return;
          }
          break;
      }
      setError(null);
      onSave(name, type, data);
    } catch (e) {
      refuse('data', t('registryEditor.errors.invalidFormat'));
    }
  };

  const changeBase = (toHex: boolean) => {
    if (busy || toHex === isHex || !isNumber(type)) return;
    const number = parseRegistryNumber(numberValue, isHex, type);
    onBaseChange(toHex);
    // Text that is no number stays as typed; Save says what is wrong with it.
    if (number !== null) setNumberValue(number.toString(toHex ? 16 : 10));
  };

  const StringField = lineBreak ? 'textarea' : 'input';
  const dataId = `${id}-data`;
  const dataField = { id: dataId, ref: dataRef, readOnly: busy, ...faulty('data') };

  return (
    <>
      <FormWindow
        title={isNew ? t('registryEditor.newValue') : t('registryEditor.editValue')}
        problem={error?.message ?? null}
        problemId={`${id}-problem`}
        refusal={refusal}
        busy={busy}
        startAt={isNew ? nameRef : dataRef}
        submitLabel={t('common:actions.save')}
        submitIcon={<Save className="h-4 w-4" aria-hidden="true" />}
        onSubmit={handleSave}
        onClose={() => { if (isChanged()) setLeaving(true); else onClose(); }}
      >
        <div className="space-y-2">
          <label htmlFor={`${id}-name`} className="text-sm font-medium">{t('registryEditor.valueName')}</label>
          <input
            ref={nameRef}
            id={`${id}-name`}
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            // Saving under another name would write a second value and keep this one.
            // Not `disabled`: the keyboard could not read which value it is.
            readOnly={!isNew || busy}
            {...faulty('name')}
            className={FIELD}
            placeholder={t('registryEditor.enterValueName')}
          />
        </div>

        <div className="space-y-2">
          <label htmlFor={`${id}-type`} className="text-sm font-medium">{t('common:labels.type')}</label>
          <select
            id={`${id}-type`}
            value={type}
            onChange={(e) => { if (!busy) setType(e.target.value as RegistryValueType); }}
            disabled={!isNew}
            aria-disabled={busy || undefined}
            className={FIELD}
          >
            {Object.entries(VALUE_TYPE_CONFIG).map(([key, config]) => (
              <option key={key} value={key}>{key} - {config.label}</option>
            ))}
          </select>
        </div>

        <div className="space-y-2">
          <label htmlFor={dataId} className="text-sm font-medium">{t('registryEditor.valueData')}</label>

          {isText(type) && (
            // One line, unless the value has more: Enter must not add a break unseen.
            <StringField
              {...(lineBreak ? { rows: 5 } : { type: 'text' })}
              {...dataField}
              data-testid="registry-string-input"
              value={stringValue}
              onChange={(e: { target: { value: string } }) => setStringValue(e.target.value)}
              className={FIELD}
              placeholder={t('registryEditor.enterStringValue')}
            />
          )}

          {isNumber(type) && (
            <div className="space-y-2">
              <div role="radiogroup" aria-label={t('registryEditor.numberBase')} className="flex items-center gap-4">
                {[true, false].map((hex) => (
                  <label key={String(hex)} className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      // One name, so that the arrow keys go from one to the other.
                      name={`${id}-base`}
                      checked={isHex === hex}
                      onChange={() => changeBase(hex)}
                    />
                    {hex ? t('registryEditor.hexadecimal') : t('registryEditor.decimal')}
                  </label>
                ))}
              </div>
              <input
                type="text"
                {...dataField}
                data-testid="registry-number-input"
                value={numberValue}
                onChange={(e) => setNumberValue(e.target.value)}
                className={cn(FIELD, 'font-mono')}
                placeholder={isHex ? t('registryEditor.enterHexValue') : t('registryEditor.enterDecimalValue')}
              />
            </div>
          )}

          {type === 'REG_BINARY' && (
            <textarea
              {...dataField}
              value={binaryValue}
              onChange={(e) => setBinaryValue(e.target.value)}
              className={cn(FIELD, 'h-32 font-mono')}
              placeholder={t('registryEditor.enterHexBytes')}
            />
          )}

          {type === 'REG_MULTI_SZ' && (
            <textarea
              {...dataField}
              value={multiValue}
              onChange={(e) => setMultiValue(e.target.value)}
              className={cn(FIELD, 'h-32')}
              placeholder={t('registryEditor.enterStrings')}
            />
          )}
        </div>
      </FormWindow>
      <ConfirmDialog
        open={leaving}
        onClose={() => setLeaving(false)}
        onConfirm={onClose}
        {...question}
        cancelLabel={t('registryEditor.unsaved.keep')}
        variant="warning"
        confirmTestId="registry-discard-confirm"
      />
    </>
  );
}

// ============================================================================
// Create Key Window
// ============================================================================

type CreateKeyProps = {
  busy: boolean;
  parentPath: string;
  refusal: Refusal | null;
  onClose: () => void;
  onCreate: (name: string) => void;
};

function CreateKey({ busy, parentPath, refusal, onClose, onCreate }: CreateKeyProps) {
  const { t } = useTranslation('remote');
  const id = useId();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const { requestClose, discardDialog } = useDiscardGuard({ dirty: name.trim() !== '', busy, onClose });

  const refuse = (message: string) => {
    setError(message);
    nameRef.current?.focus();
  };

  const handleCreate = () => {
    if (busy) return;
    if (!name.trim()) {
      refuse(t('registryEditor.errors.keyNameRequired'));
      return;
    }
    if (name.includes('\\')) {
      refuse(t('registryEditor.errors.keyNameBackslash'));
      return;
    }
    setError(null);
    onCreate(name);
  };

  return (
    <>
    <FormWindow
      title={t('registryEditor.newKey')}
      problem={error}
      problemId={`${id}-problem`}
      refusal={refusal}
      busy={busy}
      startAt={nameRef}
      submitLabel={t('common:actions.create')}
      submitIcon={<Plus className="h-4 w-4" aria-hidden="true" />}
      onSubmit={handleCreate}
      onClose={requestClose}
    >
      <div className="space-y-2">
        <p className="text-sm font-medium">{t('registryEditor.parentPath')}</p>
        <div id={`${id}-parent`} className="break-all rounded-md bg-muted px-3 py-2 font-mono text-sm">
          {parentPath || t('registryEditor.root')}
        </div>
      </div>

      <div className="space-y-2">
        <label htmlFor={`${id}-name`} className="text-sm font-medium">{t('registryEditor.keyName')}</label>
        <input
          ref={nameRef}
          id={`${id}-name`}
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          readOnly={busy}
          aria-invalid={error !== null || undefined}
          aria-describedby={error === null ? `${id}-parent` : `${id}-problem ${id}-parent`}
          className={FIELD}
          placeholder={t('registryEditor.enterKeyName')}
          onKeyDown={(e) => e.key === 'Enter' && handleCreate()}
        />
      </div>
    </FormWindow>
    {discardDialog}
    </>
  );
}

// ============================================================================
// Main Component
// ============================================================================

export default function RegistryEditor({
  deviceName,
  initialPath,
  onNavigate,
  onGetKeys,
  onGetValues,
  onSetValue,
  onDeleteValue,
  onCreateKey,
  onDeleteKey,
  className,
}: RegistryEditorProps) {
  const { t } = useTranslation('remote');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  // The API holds every registry change to `scripts:execute`, as it does running a
  // script. Null while the permissions are not known: the API decides then.
  const { permissions, can } = usePermissions();
  const readOnlyReason = permissions !== undefined && !can('scripts', 'execute')
    ? t('registryEditor.readOnlyReason') : null;
  // Not `disabled`, which would hide the reason from the keyboard. A button that
  // shows only an icon also needs an `aria-label`: its title may be the reason.
  const writeControl = (title: string, blocked: string | null = readOnlyReason) =>
    ({ title: blocked ?? title, 'aria-disabled': blocked !== null || undefined });
  // State
  const [currentHive, setCurrentHive] = useState<string>('HKEY_LOCAL_MACHINE');
  const [currentPath, setCurrentPath] = useState<string>('');
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set());
  const [keyCache, setKeyCache] = useState<Record<string, RegistryListing<RegistryKey>>>({});
  const [readValues, setValues] = useState<RegistryValue[]>([]);
  /** The key those values are of; null while none are known. */
  const [valuesOf, setValuesOf] = useState<string | null>(null);
  const [valuesTruncated, setValuesTruncated] = useState(false);
  /** A change was sent: until the key is read again, its rows may show what is no longer there. */
  const [stale, setStale] = useState(false);
  const [writing, setWriting] = useState(false);
  const writeRunning = useRef(false);
  const [loading, setLoading] = useState(false);
  const [loadingPath, setLoadingPath] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [keysError, setKeysError] = useState<string | null>(null);
  // What came of a change: on the page, or in the window it was made in.
  const [actionError, setActionError] = useState<Refusal | null>(null);
  const [windowError, setWindowError] = useState<Refusal | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<'name' | 'type' | 'data'>('name');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');

  // The value in the editor, null for a new one; undefined while the editor is closed.
  const [editingValue, setEditingValue] = useState<RegistryValue | null | undefined>(undefined);
  const [isHex, setIsHex] = useState(true);
  const [showCreateKey, setShowCreateKey] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ type: 'key'; name: string } | { type: 'value'; name: string; value: RegistryValue } | null>(null);

  // Computed
  const fullPath = pathOf(currentHive, currentPath);
  // An answer that arrives late compares its key with the one that is open now.
  const openKey = useRef(fullPath);
  openKey.current = fullPath;
  // The values of a key stay while it is read again. Those of another key never show here.
  const isRead = valuesOf === fullPath;
  const values = useMemo(() => (isRead ? readValues : []), [isRead, readValues]);
  const rootRef = useRef<HTMLDivElement>(null);
  useListFocus(rootRef, t('registryEditor.title'));
  const { retrying, startRetry } = useRetrying(loading);

  const pathSegments = useMemo(() => {
    const segments = [{ name: currentHive, path: '' }];
    if (currentPath) {
      const parts = currentPath.split('\\');
      let accumulated = '';
      for (const part of parts) {
        accumulated = accumulated ? accumulated + '\\' + part : part;
        segments.push({ name: part, path: accumulated });
      }
    }
    return segments;
  }, [currentHive, currentPath]);

  const filteredValues = useMemo(() => {
    let result = values;
    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      result = result.filter(
        v => v.name.toLowerCase().includes(query) ||
             formatValueData(v).toLowerCase().includes(query)
      );
    }
    return [...result].sort((a, b) => {
      let cmp = 0;
      if (sortBy === 'name') {
        cmp = a.name.localeCompare(b.name);
      } else if (sortBy === 'type') {
        cmp = a.type.localeCompare(b.type);
      } else {
        cmp = formatValueData(a).localeCompare(formatValueData(b));
      }
      return sortOrder === 'asc' ? cmp : -cmp;
    });
  }, [values, searchQuery, sortBy, sortOrder]);

  // Load keys for a path
  const loadKeys = useCallback(async (hive: string, path: string, mode: 'cached' | 'fresh' = 'cached'): Promise<RegistryListing<RegistryKey> | null> => {
    const cacheKey = pathOf(hive, path);
    if (mode === 'cached' && keyCache[cacheKey]) {
      return keyCache[cacheKey];
    }

    setLoadingPath(cacheKey);
    setKeysError(null);
    try {
      if (!onGetKeys) {
        throw new Error(t('registryEditor.errors.keyProvider'));
      }
      const keys = await onGetKeys(hive, path);
      setKeyCache(prev => ({ ...prev, [cacheKey]: keys }));
      return keys;
    } catch (error) {
      const message = error instanceof Error ? error.message : t('registryEditor.errors.loadKeys');
      setKeysError(t('registryEditor.errors.loadKeysDetail', { message }));
      console.error('Failed to load registry keys:', error);
      return null;
    } finally {
      setLoadingPath(prev => (prev === cacheKey ? null : prev));
    }
  }, [keyCache, onGetKeys, t]);

  // Load values for current path. Only the newest question counts: an edit or a
  // delete goes to the open key, so another key's values must never show there.
  const valuesSeq = useRef(0);
  const loadValues = useCallback(async (afterChange = false) => {
    const asked = pathOf(currentHive, currentPath);
    // A write that ends late asks for the key it was for, which may be closed by now.
    if (asked !== openKey.current) return;
    const seq = ++valuesSeq.current;
    const isLate = () => seq !== valuesSeq.current || asked !== openKey.current;
    setLoading(true);
    if (afterChange) setStale(true);
    try {
      if (!onGetValues) {
        throw new Error(stableT('registryEditor.errors.valueProvider'));
      }
      const listing = await onGetValues(currentHive, currentPath);
      if (isLate()) return;
      setValues(listing.items);
      setValuesOf(asked);
      setValuesTruncated(listing.truncated);
      setLoadError(null);
    } catch (error) {
      if (isLate()) return;
      const message = error instanceof Error ? error.message : stableT('registryEditor.errors.loadValues');
      setLoadError(stableT('registryEditor.errors.loadValuesDetail', { message }));
      console.error('Failed to load values:', error);
      setValuesOf(null);
      setValuesTruncated(false);
    } finally {
      if (seq === valuesSeq.current) {
        setLoading(false);
        setStale(false);
      }
    }
  }, [currentHive, currentPath, onGetValues, stableT]);

  // A dialog belongs to the key it was opened in.
  useEffect(() => {
    setEditingValue(undefined);
    setShowCreateKey(false);
    setDeleteTarget(null);
    setWindowError(null);
    setLoadError(null);
  }, [currentHive, currentPath]);

  // Load values when path changes
  useEffect(() => {
    setActionError(null);
    loadValues();
    onNavigate?.(currentHive, currentPath);
  }, [currentHive, currentPath, loadValues, onNavigate]);

  // Handle initial path
  useEffect(() => {
    if (initialPath) {
      const parts = initialPath.split('\\');
      if (parts.length > 0) {
        const hive = REGISTRY_HIVES.find(h => h.path === parts[0] || h.shortName === parts[0]);
        if (hive) {
          setCurrentHive(hive.path);
          setCurrentPath(parts.slice(1).join('\\'));
        }
      }
    }
  }, [initialPath]);

  // Toggle tree node
  const handleToggle = useCallback(async (path: string) => {
    const isExpanded = expandedKeys.has(path);
    if (isExpanded) {
      setExpandedKeys(prev => {
        const next = new Set(prev);
        next.delete(path);
        return next;
      });
    } else {
      const parts = path.split('\\');
      const hive = parts[0];
      const keyPath = parts.slice(1).join('\\');
      // A list that could not be read stays closed: open, it would look empty.
      if (await loadKeys(hive, keyPath) === null) return;
      setExpandedKeys(prev => new Set([...prev, path]));
    }
  }, [expandedKeys, loadKeys]);

  // Select a key
  const handleSelect = useCallback((hive: string, path: string) => {
    setCurrentHive(hive);
    setCurrentPath(path);
  }, []);

  // Navigate to breadcrumb segment
  const handleBreadcrumbClick = (index: number) => {
    if (index === 0) {
      setCurrentPath('');
    } else {
      const newPath = pathSegments.slice(1, index + 1).map(s => s.name).join('\\');
      setCurrentPath(newPath);
    }
  };

  // Toggle sort
  const toggleSort = (column: 'name' | 'type' | 'data') => {
    if (sortBy === column) {
      setSortOrder(prev => prev === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(column);
      setSortOrder('asc');
    }
  };

  const rowControl = (title: string, blocked: string | null = readOnlyReason) =>
    ({ ...writeControl(title, blocked), 'aria-disabled': blocked !== null || stale || undefined });

  const sortHead = { activeSort: sortBy, direction: sortOrder, onSort: toggleSort, namespace: 'common', className: 'px-4' };

  /**
   * Runs one change. Its dialog stays, locked, until the device has answered, and
   * a change that ends after another key was opened leaves that key alone. After
   * an outcome nobody knows, or when the device holds something else than was
   * shown, `reread` asks the device again.
   */
  const runWrite = async (
    write: () => Promise<void> | undefined,
    { fallback, detail, close, reread }: {
      fallback: string;
      detail: (message: string) => string;
      close: () => void;
      reread: (outcome: 'done' | 'unknown') => void;
    },
  ) => {
    if (writeRunning.current) return;
    writeRunning.current = true;
    setWriting(true);
    setActionError(null);
    setWindowError(null);
    const isOpen = () => openKey.current === fullPath;
    try {
      await write();
      if (isOpen()) close();
      reread('done');
    } catch (error) {
      console.error('[RegistryEditor] A change failed:', error);
      const unknown = error instanceof UnverifiedOperationError;
      const conflict = error instanceof ActionError && CONFLICT_CODES.has(error.code ?? '');
      const message = error instanceof Error ? error.message : fallback;
      if (isOpen()) {
        // The page says what became of these in a toast as well.
        const told = unknown || error instanceof ActionError;
        // What it was opened with is no longer what the device holds.
        if (unknown || conflict) {
          setActionError({ message, told });
          close();
        } else {
          setWindowError({ message: detail(message), told });
        }
      }
      if (unknown || conflict) reread('unknown');
    } finally {
      writeRunning.current = false;
      setWriting(false);
    }
  };

  /** Asks the device for the keys below `path` again, and opens it once they are known. */
  const rereadKeys = async (path: string) => {
    if (await loadKeys(currentHive, path, 'fresh') === null) return;
    const parent = pathOf(currentHive, path);
    setExpandedKeys(prev => new Set([...prev, parent]));
  };

  // Value operations
  const handleEditValue = (value: RegistryValue) => {
    if (readOnlyReason || stale) return;
    if (!wasReadExactly(value) || !fitsTheDialog(value)) return;
    setWindowError(null);
    setEditingValue(value);
  };

  const handleNewValue = () => {
    if (readOnlyReason) return;
    setWindowError(null);
    setEditingValue(null);
  };

  const handleNewKey = () => {
    if (readOnlyReason) return;
    setWindowError(null);
    setShowCreateKey(true);
  };

  const askDelete = (target: NonNullable<typeof deleteTarget>) => {
    if (readOnlyReason || (stale && target.type === 'value')) return;
    setWindowError(null);
    setDeleteTarget(target);
  };

  const handleSaveValue = (name: string, type: RegistryValueType, data: unknown) => runWrite(
    // A new value must not exist yet, whatever this page has listed.
    () => onSetValue?.(currentHive, currentPath, name, type, data, editingValue ? expectedOf(editingValue) : null),
    {
      fallback: t('registryEditor.errors.saveValue'),
      detail: (message) => t('registryEditor.errors.saveValueDetail', { message }),
      close: () => setEditingValue(undefined),
      reread: () => void loadValues(true),
    },
  );

  const handleDeleteValue = async () => {
    if (deleteTarget?.type !== 'value') return;
    const { name, value } = deleteTarget;
    await runWrite(() => onDeleteValue?.(currentHive, currentPath, name, { ...expectedOf(value), exact: wasReadExactly(value) }), {
      fallback: t('registryEditor.errors.deleteValue'),
      detail: (message) => t('registryEditor.errors.deleteValueDetail', { message }),
      close: () => setDeleteTarget(null),
      reread: () => void loadValues(true),
    });
  };

  // Key operations
  const handleCreateKey = (name: string) => runWrite(
    () => onCreateKey?.(currentHive, currentPath ? currentPath + '\\' + name : name),
    {
      fallback: t('registryEditor.errors.createKey'),
      detail: (message) => t('registryEditor.errors.createKeyDetail', { message }),
      close: () => setShowCreateKey(false),
      reread: () => void rereadKeys(currentPath),
    },
  );

  const handleDeleteKey = async () => {
    if (deleteTarget?.type !== 'key') return;
    const parentPath = currentPath.split('\\').slice(0, -1).join('\\');
    await runWrite(() => onDeleteKey?.(currentHive, currentPath), {
      fallback: t('registryEditor.errors.deleteKey'),
      detail: (message) => t('registryEditor.errors.deleteKeyDetail', { message }),
      close: () => setDeleteTarget(null),
      reread: (outcome) => {
        void rereadKeys(parentPath);
        if (outcome === 'unknown') void loadValues(true);
        else if (openKey.current === fullPath) setCurrentPath(parentPath);
      },
    });
  };

  // Copy path to clipboard
  const copyPath = () => {
    navigator.clipboard.writeText(fullPath);
  };

  return (
    <div ref={rootRef} className={cn('flex h-auto shrink-0 flex-col overflow-hidden rounded-lg border bg-background md:h-full md:min-h-120 md:shrink', className)}>
      {/* Header */}
      <div className="flex items-center justify-between gap-2 px-4 py-3 border-b bg-muted/20">
        <div className="flex min-w-0 items-center gap-3">
          <Database className="h-5 w-5 shrink-0 text-primary" />
          <div className="min-w-0">
            <h2 className="font-semibold">{t('registryEditor.title')}</h2>
            {deviceName && (
              <p className="text-xs text-muted-foreground wrap-break-word">{deviceName}</p>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => loadValues()}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
            title={t('common:actions.refresh')}
          >
            <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
          </button>
        </div>
      </div>

      {/* Address Bar */}
      <div className="flex items-center gap-2 px-4 py-2 border-b bg-muted/10">
        <div className="flex items-center gap-1 flex-1 min-w-0 overflow-x-auto">
          {pathSegments.map((segment, index) => (
            <div key={segment.path} className="flex items-center">
              {index > 0 && <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />}
              <button
                type="button"
                data-print="keep"
                onClick={() => handleBreadcrumbClick(index)}
                className={cn(
                  'px-2 py-1 text-sm rounded hover:bg-muted whitespace-nowrap',
                  index === pathSegments.length - 1 && 'font-medium'
                )}
              >
                {segment.name}
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          onClick={copyPath}
          className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted shrink-0"
          title={t('registryEditor.copyPath')}
        >
          <Copy className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Main Content */}
      <div data-testid="two-panes" className="flex flex-1 min-h-0 flex-col md:flex-row">
        {/* Tree View (30%) */}
        <div className="max-h-64 shrink-0 overflow-auto border-b md:max-h-none md:w-[30%] md:border-b-0 md:border-r">
          <ul className="py-2" aria-label={t('registryEditor.keys')}>
            {REGISTRY_HIVES.map((hive) => (
              <TreeNode
                key={hive.path}
                hive={hive}
                level={0}
                expandedKeys={expandedKeys}
                selectedPath={fullPath}
                loadingPath={loadingPath}
                keyCache={keyCache}
                onToggle={handleToggle}
                onSelect={handleSelect}
                currentHive={hive.path}
              />
            ))}
          </ul>
        </div>

        {/* Values Panel (70%) */}
        <div className="flex-1 flex flex-col min-w-0">
          {/* Values Toolbar */}
          <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b bg-muted/10">
            <div className="relative min-w-40 max-w-xs flex-1">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-9 pr-3 py-1.5 text-sm border rounded-md bg-background focus:outline-hidden focus:ring-2 focus:ring-primary/50"
                placeholder={t('registryEditor.searchPlaceholder')}
              />
            </div>
            <div className="flex items-center gap-1 ml-auto">
              <button
                type="button"
                onClick={handleNewValue}
                data-testid="registry-new-value"
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-md hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                {...writeControl(t('registryEditor.newValue'))}
              >
                <Plus className="h-4 w-4" />
                {t('registryEditor.value')}
              </button>
              <button
                type="button"
                onClick={handleNewKey}
                data-testid="registry-new-key"
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-md hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                {...writeControl(t('registryEditor.newKey'))}
              >
                <Plus className="h-4 w-4" />
                {t('registryEditor.key')}
              </button>
              {currentPath && (
                <button
                  type="button"
                  onClick={() => askDelete({ type: 'key', name: currentPath.split('\\').pop() || '' })}
                  data-testid="registry-delete-key"
                  className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-red-600 rounded-md hover:bg-red-50 dark:hover:bg-red-900/20 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                  aria-label={t('registryEditor.deleteKey')}
                  {...writeControl(t('registryEditor.deleteKey'))}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>

          {/* Reading needs devices:execute: without it the errors say what is wrong. */}
          {readOnlyReason && can('devices', 'execute') && (
            <p data-testid="registry-read-only" className="border-b bg-muted/40 px-4 py-2 text-sm text-muted-foreground">
              {readOnlyReason}
            </p>
          )}

          <RefusalBox refusal={actionError} className="mx-4 mt-3" />

          {/* Always here, so that what could not be read is read out once, when it comes. */}
          {/* Two regions: what comes in one must not read the other out again. */}
          <div role="alert">
            {keysError && <p data-testid="registry-keys-error" className={cn(ERROR_BOX, 'mx-4 mt-3')}>{keysError}</p>}
          </div>
          <div role="alert">
            {loadError && <p className={cn(ERROR_BOX, 'mx-4 mt-3')}>{retrying ? t('common:states.loading') : loadError}</p>}
          </div>
          {loadError && (
            <button
              type="button"
              onClick={() => { if (!loading) { startRetry(); void loadValues(); } }}
              aria-disabled={loading || undefined}
              className="mx-4 mt-2 self-start rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {t('common:actions.retry')}
            </button>
          )}

          {valuesTruncated && isRead && (
            <p data-testid="registry-values-truncated" className="border-b bg-warning/10 px-4 py-2 text-sm text-warning">
              {t('registryEditor.valuesTruncated', { count: values.length })}
            </p>
          )}

          {/* Values Table */}
          <div className="flex-1 overflow-auto max-sm:order-2">
            <table className="min-w-full divide-y" aria-busy={loading || undefined}>
              <thead className={STICKY_TABLE_HEAD_ON_PAGE}>
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3 w-8" />
                  <SortableTh label={t('common:labels.name')} sortKey="name" {...sortHead} />
                  <SortableTh label={t('common:labels.type')} sortKey="type" {...sortHead} className="w-32 px-4" />
                  <SortableTh label={t('registryEditor.data')} sortKey="data" {...sortHead} />
                  <th className="px-4 py-3 w-24 sm:max-xl:sticky sm:max-xl:right-0 sm:max-xl:bg-muted" />
                </tr>
              </thead>
              <tbody className={cn('divide-y', stale && 'opacity-60')}>
                {!isRead && !loadError ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center">
                      <Loader2 className="h-6 w-6 animate-spin mx-auto text-muted-foreground" />
                    </td>
                  </tr>
                ) : loadError ? null : filteredValues.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-sm text-muted-foreground">
                      {searchQuery ? t('registryEditor.noMatchingValues') : t('registryEditor.noValues')}
                    </td>
                  </tr>
                ) : (
                  filteredValues.map((value) => {
                    // A type outside the table (REG_NONE, REG_LINK) is listed, not edited.
                    const typeConfig = VALUE_TYPE_CONFIG[value.type] ?? { icon: Binary, color: 'text-muted-foreground' };
                    const exact = wasReadExactly(value);
                    const notExactReason = value.type === 'REG_MULTI_SZ'
                      ? t('registryEditor.listNotExactReason') : t('registryEditor.notExactReason');
                    const reason = readOnlyReason ?? (!exact ? notExactReason
                      : fitsTheDialog(value) ? null : t('registryEditor.lineBreaksReason'));
                    const TypeIcon = typeConfig.icon;

                    return (
                      <tr
                        key={value.name}
                        data-focus-row={value.name}
                        className="transition hover:bg-muted/40 cursor-pointer"
                        onDoubleClick={() => handleEditValue(value)}
                      >
                        <td className="px-4 py-2">
                          <TypeIcon className={cn('h-4 w-4', typeConfig.color)} />
                        </td>
                        <td className="px-4 py-2 text-sm font-medium">
                          {value.name === '(Default)' ? (
                            <span className="text-muted-foreground italic">{value.name}</span>
                          ) : (
                            value.name
                          )}
                        </td>
                        <td className="px-4 py-2">
                          <span className={cn(
                            'inline-flex items-center px-2 py-0.5 rounded text-xs font-medium',
                            'bg-muted text-muted-foreground'
                          )}>
                            {value.type}
                          </span>
                        </td>
                        <td className="px-4 py-2 text-sm text-muted-foreground font-mono truncate max-w-md">
                          {formatValueData(value) || (exact ? t('registryEditor.valueNotSet') : null)}
                          {!exact && (
                            <span className="ml-1 font-sans italic" title={notExactReason}>
                              {t('registryEditor.notExact')}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-2 sm:max-xl:sticky sm:max-xl:right-0 sm:max-xl:bg-card">
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleEditValue(value)}
                              data-testid="registry-edit-value"
                              className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                              aria-label={t('rowAction', { action: t('common:actions.edit'), name: value.name })}
                              {...rowControl(t('common:actions.edit'), reason)}
                            >
                              <Edit3 className="h-3.5 w-3.5" />
                            </button>
                            {value.name !== '(Default)' && (
                              <button
                                type="button"
                                onClick={() => askDelete({ type: 'value', name: value.name, value })}
                                data-testid="registry-delete-value"
                                className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted text-red-500 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                                aria-label={t('rowAction', { action: t('common:actions.delete'), name: value.name })}
                                {...rowControl(t('common:actions.delete'))}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* Status Bar. Above the values on a phone, where the page grows with them and nobody gets below. */}
          <div data-testid="registry-status-bar" className="flex flex-wrap items-center justify-between gap-x-4 px-4 py-2 border-t bg-muted/10 text-xs text-muted-foreground max-sm:order-1 max-sm:border-b max-sm:border-t-0">
            {/* No number before they are read, nor beside a failed read. The space keeps the height of the bar. */}
            <span>{isRead ? t('registryEditor.valueCount', { count: filteredValues.length }) : '\u00a0'}</span>
          </div>
        </div>
      </div>

      {/* Windows */}
      {editingValue !== undefined && (
        <ValueEditor
          value={editingValue}
          isHex={isHex}
          onBaseChange={setIsHex}
          // Of a list that is being read again the device says which names are taken.
          takenNames={stale ? [] : values.map((value) => value.name)}
          busy={writing}
          refusal={windowError}
          onClose={() => setEditingValue(undefined)}
          onSave={handleSaveValue}
        />
      )}

      {showCreateKey && (
        <CreateKey
          busy={writing}
          parentPath={fullPath}
          refusal={windowError}
          onClose={() => setShowCreateKey(false)}
          onCreate={handleCreateKey}
        />
      )}

      {deleteTarget && (
        <ConfirmDialog
          open
          isLoading={writing}
          title={deleteTarget.type === 'key' ? t('registryEditor.deleteKey') : t('registryEditor.deleteValue')}
          message={deleteTarget.type === 'key'
            ? t('registryEditor.deleteKeyConfirm', { name: deleteTarget.name })
            : t('registryEditor.deleteValueConfirm', { name: deleteTarget.name })}
          confirmLabel={t('common:actions.delete')}
          onClose={() => setDeleteTarget(null)}
          onConfirm={deleteTarget.type === 'key' ? handleDeleteKey : handleDeleteValue}
          confirmTestId="registry-delete-confirm"
        >
          {windowError && <RefusalBox refusal={windowError} />}
        </ConfirmDialog>
      )}
    </div>
  );
}
