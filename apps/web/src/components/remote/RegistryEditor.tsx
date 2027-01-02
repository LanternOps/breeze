import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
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
    <div>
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
            className="flex h-4 w-4 items-center justify-center hover:bg-muted rounded"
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
        <span className="truncate">{name}</span>
        {hive && (
          <span className="text-xs text-muted-foreground ml-1">({hive.shortName})</span>
        )}
      </div>
      {isExpanded && children.length > 0 && (
        <div>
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
            <p data-testid="registry-keys-truncated" className={cn('py-1 pr-2 text-xs text-warning', paddingLeftPxClass((level + 1) * 16 + 8))}>
              {t('registryEditor.keysTruncated', { count: children.length })}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// Value Editor Modal
// ============================================================================

type ValueEditorModalProps = {
  isOpen: boolean;
  isNew: boolean;
  value: RegistryValue | null;
  /** Names the open key has already. */
  takenNames: string[];
  /** A write runs: nothing here can be used until it has ended. */
  busy: boolean;
  onClose: () => void;
  onSave: (name: string, type: RegistryValueType, data: unknown) => void;
};

function ValueEditorModal({ isOpen, isNew, value, takenNames, busy, onClose, onSave }: ValueEditorModalProps) {
  const { t } = useTranslation('remote');
  const [name, setName] = useState(value?.name || '');
  const [type, setType] = useState<RegistryValueType>(value?.type || 'REG_SZ');
  const [stringValue, setStringValue] = useState('');
  const [numberValue, setNumberValue] = useState('0');
  const [isHex, setIsHex] = useState(true);
  const [binaryValue, setBinaryValue] = useState('');
  const [multiValue, setMultiValue] = useState('');
  // A text field changes every line break to \n. Saving puts the kind back that was read.
  const lineBreak = value && (value.type === 'REG_SZ' || value.type === 'REG_EXPAND_SZ') ? lineBreakOf(String(value.data)) : '';
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (value) {
      setName(value.name);
      setType(value.type);

      if (value.type === 'REG_SZ' || value.type === 'REG_EXPAND_SZ') {
        setStringValue(String(value.data).replace(/\r\n|\r/g, '\n'));
      } else if (value.type === 'REG_DWORD' || value.type === 'REG_QWORD') {
        // The dialog opens only for a value that was read exactly (`wasReadExactly`).
        setNumberValue(numberOf(value)?.toString(isHex ? 16 : 10) ?? '');
      } else if (value.type === 'REG_BINARY') {
        setBinaryValue(formatBinaryData(value.data as Uint8Array));
      } else if (value.type === 'REG_MULTI_SZ') {
        setMultiValue((value.data as string[]).join('\n'));
      }
    } else {
      setName('');
      setType('REG_SZ');
      setStringValue('');
      setNumberValue('0');
      setBinaryValue('');
      setMultiValue('');
    }
    setError(null);
  }, [value, isOpen]);

  const handleSave = () => {
    if (!name.trim() && isNew) {
      setError(t('registryEditor.errors.valueNameRequired'));
      return;
    }
    if (isNew && takenNames.some((taken) => sameName(taken, name))) {
      setError(t('registryEditor.errors.valueNameTaken', { name }));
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
            setError(t('registryEditor.errors.numberRange', { bits: registryNumberBits(type) }));
            return;
          }
          // As text: a JSON number cannot carry 64 bits.
          data = type === 'REG_QWORD' ? number.toString() : Number(number);
          break;
        }
        case 'REG_BINARY':
          data = parseBinaryData(binaryValue);
          if (data === null) {
            setError(t('registryEditor.errors.invalidFormat'));
            return;
          }
          break;
        case 'REG_MULTI_SZ':
          data = parseListEntries(multiValue);
          if (data === null) {
            setError(t('registryEditor.errors.listEntries'));
            return;
          }
          break;
      }
      setError(null);
      onSave(name, type, data);
    } catch (e) {
      setError(t('registryEditor.errors.invalidFormat'));
    }
  };

  const changeBase = (toHex: boolean) => {
    if (toHex === isHex || (type !== 'REG_DWORD' && type !== 'REG_QWORD')) return;
    const number = parseRegistryNumber(numberValue, isHex, type);
    setIsHex(toHex);
    // Text that is no number stays as typed; Save says what is wrong with it.
    if (number !== null) setNumberValue(number.toString(toHex ? 16 : 10));
  };

  if (!isOpen) return null;

  const StringField = lineBreak ? 'textarea' : 'input';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="bg-background border rounded-lg shadow-lg w-full max-w-lg mx-4">
        <div className="flex items-center justify-between px-4 py-3 border-b">
          <h3 className="text-sm font-semibold">
            {isNew ? t('registryEditor.newValue') : t('registryEditor.editValue')}
          </h3>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-4 space-y-4">
          {error && (
            <div role="alert" className="flex items-center gap-2 text-sm text-red-500 bg-red-50 dark:bg-red-900/20 p-2 rounded">
              <AlertCircle className="h-4 w-4" />
              {error}
            </div>
          )}

          <div className="space-y-2">
            <label className="text-sm font-medium">{t('registryEditor.valueName')}</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              // Saving under another name would write a second value and keep this one.
              disabled={!isNew}
              className="w-full px-3 py-2 border rounded-md bg-background focus:outline-hidden focus:ring-2 focus:ring-primary/50 disabled:opacity-50"
              placeholder={t('registryEditor.enterValueName')}
            />
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">{t('common:labels.type')}</label>
            <select
              value={type}
              onChange={(e) => setType(e.target.value as RegistryValueType)}
              disabled={!isNew}
              className="w-full px-3 py-2 border rounded-md bg-background focus:outline-hidden focus:ring-2 focus:ring-primary/50 disabled:opacity-50"
            >
              {Object.entries(VALUE_TYPE_CONFIG).map(([key, config]) => (
                <option key={key} value={key}>{key} - {config.label}</option>
              ))}
            </select>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">{t('registryEditor.valueData')}</label>

            {(type === 'REG_SZ' || type === 'REG_EXPAND_SZ') && (
              // One line, unless the value has more: Enter must not add a break unseen.
              <StringField
                {...(lineBreak ? { rows: 5 } : { type: 'text' })}
                data-testid="registry-string-input"
                value={stringValue}
                onChange={(e: { target: { value: string } }) => setStringValue(e.target.value)}
                className="w-full px-3 py-2 border rounded-md bg-background focus:outline-hidden focus:ring-2 focus:ring-primary/50"
                placeholder={t('registryEditor.enterStringValue')}
              />
            )}

            {(type === 'REG_DWORD' || type === 'REG_QWORD') && (
              <div className="space-y-2">
                <div className="flex items-center gap-4">
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      checked={isHex}
                      onChange={() => changeBase(true)}
                    />
                    {t('registryEditor.hexadecimal')}
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      checked={!isHex}
                      onChange={() => changeBase(false)}
                    />
                    {t('registryEditor.decimal')}
                  </label>
                </div>
                <input
                  type="text"
                  data-testid="registry-number-input"
                  value={numberValue}
                  onChange={(e) => setNumberValue(e.target.value)}
                  className="w-full px-3 py-2 border rounded-md bg-background font-mono focus:outline-hidden focus:ring-2 focus:ring-primary/50"
                  placeholder={isHex ? t('registryEditor.enterHexValue') : t('registryEditor.enterDecimalValue')}
                />
              </div>
            )}

            {type === 'REG_BINARY' && (
              <textarea
                value={binaryValue}
                onChange={(e) => setBinaryValue(e.target.value)}
                className="w-full px-3 py-2 border rounded-md bg-background font-mono text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/50 h-32"
                placeholder={t('registryEditor.enterHexBytes')}
              />
            )}

            {type === 'REG_MULTI_SZ' && (
              <textarea
                value={multiValue}
                onChange={(e) => setMultiValue(e.target.value)}
                className="w-full px-3 py-2 border rounded-md bg-background focus:outline-hidden focus:ring-2 focus:ring-primary/50 h-32"
                placeholder={t('registryEditor.enterStrings')}
              />
            )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t bg-muted/20">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="px-4 py-2 text-sm font-medium rounded-md hover:bg-muted disabled:opacity-50"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={busy}
            aria-busy={busy}
            className="flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-50 px-4 py-2 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-primary/90"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            {t('common:actions.save')}
          </button>
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// Create Key Modal
// ============================================================================

type CreateKeyModalProps = {
  isOpen: boolean;
  busy: boolean;
  parentPath: string;
  onClose: () => void;
  onCreate: (name: string) => void;
};

function CreateKeyModal({ isOpen, busy, parentPath, onClose, onCreate }: CreateKeyModalProps) {
  const { t } = useTranslation('remote');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setName('');
    setError(null);
  }, [isOpen]);

  const handleCreate = () => {
    if (busy) return;
    if (!name.trim()) {
      setError(t('registryEditor.errors.keyNameRequired'));
      return;
    }
    if (name.includes('\\')) {
      setError(t('registryEditor.errors.keyNameBackslash'));
      return;
    }
    onCreate(name);
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="bg-background border rounded-lg shadow-lg w-full max-w-md mx-4">
        <div className="flex items-center justify-between px-4 py-3 border-b">
          <h3 className="text-sm font-semibold">{t('registryEditor.newKey')}</h3>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-4 space-y-4">
          {error && (
            <div className="flex items-center gap-2 text-sm text-red-500 bg-red-50 dark:bg-red-900/20 p-2 rounded">
              <AlertCircle className="h-4 w-4" />
              {error}
            </div>
          )}

          <div className="space-y-2">
            <label className="text-sm font-medium">{t('registryEditor.parentPath')}</label>
            <div className="px-3 py-2 bg-muted rounded-md text-sm font-mono truncate">
              {parentPath || t('registryEditor.root')}
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">{t('registryEditor.keyName')}</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full px-3 py-2 border rounded-md bg-background focus:outline-hidden focus:ring-2 focus:ring-primary/50"
              placeholder={t('registryEditor.enterKeyName')}
              autoFocus
              onKeyDown={(e) => e.key === 'Enter' && handleCreate()}
            />
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t bg-muted/20">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="px-4 py-2 text-sm font-medium rounded-md hover:bg-muted disabled:opacity-50"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            onClick={handleCreate}
            disabled={busy}
            aria-busy={busy}
            className="flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-50 px-4 py-2 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-primary/90"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
            {t('common:actions.create')}
          </button>
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// Confirm Delete Modal
// ============================================================================

type ConfirmDeleteModalProps = {
  isOpen: boolean;
  busy: boolean;
  title: string;
  message: string;
  onClose: () => void;
  onConfirm: () => void;
};

function ConfirmDeleteModal({ isOpen, busy, title, message, onClose, onConfirm }: ConfirmDeleteModalProps) {
  const { t } = useTranslation('remote');
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="bg-background border rounded-lg shadow-lg w-full max-w-md mx-4">
        <div className="flex items-center justify-between px-4 py-3 border-b">
          <h3 className="font-semibold text-red-600">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-4">
          <p className="text-sm text-muted-foreground">{message}</p>
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t bg-muted/20">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="px-4 py-2 text-sm font-medium rounded-md hover:bg-muted disabled:opacity-50"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            aria-busy={busy}
            className="flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-50 px-4 py-2 text-sm font-medium bg-red-600 text-white rounded-md hover:bg-red-700"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
            {t('common:actions.delete')}
          </button>
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// Main Component
// ============================================================================

export default function RegistryEditor({
  deviceId,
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
  const [values, setValues] = useState<RegistryValue[]>([]);
  const [valuesTruncated, setValuesTruncated] = useState(false);
  const [writing, setWriting] = useState(false);
  const writeRunning = useRef(false);
  const [loading, setLoading] = useState(false);
  const [loadingPath, setLoadingPath] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [keysError, setKeysError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<'name' | 'type' | 'data'>('name');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');

  // Modal states
  const [editingValue, setEditingValue] = useState<RegistryValue | null>(null);
  const [isNewValue, setIsNewValue] = useState(false);
  const [showValueEditor, setShowValueEditor] = useState(false);
  const [showCreateKey, setShowCreateKey] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ type: 'key'; name: string } | { type: 'value'; name: string; value: RegistryValue } | null>(null);

  // Computed
  const fullPath = pathOf(currentHive, currentPath);
  // An answer that arrives late compares its key with the one that is open now.
  const openKey = useRef(fullPath);
  openKey.current = fullPath;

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
    return result.sort((a, b) => {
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
    try {
      if (!onGetKeys) {
        throw new Error(t('registryEditor.errors.keyProvider'));
      }
      const keys = await onGetKeys(hive, path);
      setKeyCache(prev => ({ ...prev, [cacheKey]: keys }));
      setKeysError(null);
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
  const loadValues = useCallback(async () => {
    const asked = pathOf(currentHive, currentPath);
    // A write that ends late asks for the key it was for, which may be closed by now.
    if (asked !== openKey.current) return;
    const seq = ++valuesSeq.current;
    const isLate = () => seq !== valuesSeq.current || asked !== openKey.current;
    setLoading(true);
    try {
      if (!onGetValues) {
        throw new Error(stableT('registryEditor.errors.valueProvider'));
      }
      const listing = await onGetValues(currentHive, currentPath);
      if (isLate()) return;
      setValues(listing.items);
      setValuesTruncated(listing.truncated);
      setLoadError(null);
    } catch (error) {
      if (isLate()) return;
      const message = error instanceof Error ? error.message : stableT('registryEditor.errors.loadValues');
      setLoadError(stableT('registryEditor.errors.loadValuesDetail', { message }));
      console.error('Failed to load values:', error);
      setValues([]);
      setValuesTruncated(false);
    } finally {
      if (seq === valuesSeq.current) setLoading(false);
    }
  }, [currentHive, currentPath, onGetValues, stableT]);

  // A dialog belongs to the key it was opened in.
  useEffect(() => {
    setShowValueEditor(false);
    setShowCreateKey(false);
    setDeleteTarget(null);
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
    const isOpen = () => openKey.current === fullPath;
    try {
      await write();
      if (isOpen()) {
        setActionError(null);
        close();
      }
      reread('done');
    } catch (error) {
      console.error('[RegistryEditor] A change failed:', error);
      const unknown = error instanceof UnverifiedOperationError;
      const conflict = error instanceof ActionError && CONFLICT_CODES.has(error.code ?? '');
      const message = error instanceof Error ? error.message : fallback;
      if (isOpen()) {
        setActionError(unknown || conflict ? message : detail(message));
        // What it was opened with is no longer what the device holds.
        if (unknown || conflict) close();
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
    if (readOnlyReason) return;
    if (!wasReadExactly(value) || !fitsTheDialog(value)) return;
    setEditingValue(value);
    setIsNewValue(false);
    setShowValueEditor(true);
  };

  const handleNewValue = () => {
    if (readOnlyReason) return;
    setEditingValue(null);
    setIsNewValue(true);
    setShowValueEditor(true);
  };

  const handleSaveValue = (name: string, type: RegistryValueType, data: unknown) => runWrite(
    // A new value must not exist yet, whatever this page has listed.
    () => onSetValue?.(currentHive, currentPath, name, type, data, !isNewValue && editingValue ? expectedOf(editingValue) : null),
    {
      fallback: t('registryEditor.errors.saveValue'),
      detail: (message) => t('registryEditor.errors.saveValueDetail', { message }),
      close: () => setShowValueEditor(false),
      reread: () => void loadValues(),
    },
  );

  const handleDeleteValue = async () => {
    if (deleteTarget?.type !== 'value') return;
    const { name, value } = deleteTarget;
    await runWrite(() => onDeleteValue?.(currentHive, currentPath, name, { ...expectedOf(value), exact: wasReadExactly(value) }), {
      fallback: t('registryEditor.errors.deleteValue'),
      detail: (message) => t('registryEditor.errors.deleteValueDetail', { message }),
      close: () => setDeleteTarget(null),
      reread: () => void loadValues(),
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
        if (outcome === 'unknown') void loadValues();
        else if (openKey.current === fullPath) setCurrentPath(parentPath);
      },
    });
  };

  // Copy path to clipboard
  const copyPath = () => {
    navigator.clipboard.writeText(fullPath);
  };

  return (
    <div className={cn('flex flex-col h-full bg-background border rounded-lg overflow-hidden', className)}>
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3 border-b bg-muted/20">
        <div className="flex items-center gap-3">
          <Database className="h-5 w-5 text-primary" />
          <div>
            <h2 className="font-semibold">{t('registryEditor.title')}</h2>
            {deviceName && (
              <p className="text-xs text-muted-foreground">{deviceName}</p>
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
      <div className="flex flex-1 min-h-0">
        {/* Tree View (30%) */}
        <div className="u-w-pct-30 border-r overflow-auto">
          <div className="py-2">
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
          </div>
        </div>

        {/* Values Panel (70%) */}
        <div className="flex-1 flex flex-col min-w-0">
          {/* Values Toolbar */}
          <div className="flex items-center gap-2 px-4 py-2 border-b bg-muted/10">
            <div className="relative flex-1 max-w-xs">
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
                onClick={() => !readOnlyReason && setShowCreateKey(true)}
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
                  onClick={() => !readOnlyReason && setDeleteTarget({ type: 'key', name: currentPath.split('\\').pop() || '' })}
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

          {[actionError, keysError].map((message, index) => message && (
            <div
              key={index === 0 ? 'action' : 'keys'}
              role="alert"
              data-testid={index === 0 ? 'registry-action-error' : 'registry-keys-error'}
              className="mx-4 mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {message}
            </div>
          ))}

          {loadError && (
            <div className="mx-4 mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              <div className="flex items-center justify-between gap-3">
                <span>{loadError}</span>
                <button
                  type="button"
                  onClick={() => {
                    void loadValues();
                  }}
                  className="shrink-0 rounded-md border border-destructive/40 px-2 py-1 text-xs font-medium hover:bg-destructive/10"
                >
                  {t('common:actions.retry')}
                </button>
              </div>
            </div>
          )}

          {valuesTruncated && !loading && !loadError && (
            <p data-testid="registry-values-truncated" className="border-b bg-warning/10 px-4 py-2 text-sm text-warning">
              {t('registryEditor.valuesTruncated', { count: values.length })}
            </p>
          )}

          {/* Values Table */}
          <div className="flex-1 overflow-auto">
            <table className="min-w-full divide-y">
              <thead className={STICKY_TABLE_HEAD_ON_PAGE}>
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3 w-8" />
                  <th
                    className="px-4 py-3 cursor-pointer hover:text-foreground"
                    onClick={() => toggleSort('name')}
                  >
                    {t('common:labels.name')}
                    {sortBy === 'name' && (
                      <span className="ml-1">{sortOrder === 'asc' ? '\u2191' : '\u2193'}</span>
                    )}
                  </th>
                  <th
                    className="px-4 py-3 cursor-pointer hover:text-foreground w-32"
                    onClick={() => toggleSort('type')}
                  >
                    {t('common:labels.type')}
                    {sortBy === 'type' && (
                      <span className="ml-1">{sortOrder === 'asc' ? '\u2191' : '\u2193'}</span>
                    )}
                  </th>
                  <th
                    className="px-4 py-3 cursor-pointer hover:text-foreground"
                    onClick={() => toggleSort('data')}
                  >
                    {t('registryEditor.data')}
                    {sortBy === 'data' && (
                      <span className="ml-1">{sortOrder === 'asc' ? '\u2191' : '\u2193'}</span>
                    )}
                  </th>
                  <th className="px-4 py-3 w-24" />
                </tr>
              </thead>
              <tbody className="divide-y">
                {loading ? (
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
                        <td className="px-4 py-2">
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleEditValue(value)}
                              data-testid="registry-edit-value"
                              className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                              aria-label={t('common:actions.edit')}
                              {...writeControl(t('common:actions.edit'), reason)}
                            >
                              <Edit3 className="h-3.5 w-3.5" />
                            </button>
                            {value.name !== '(Default)' && (
                              <button
                                type="button"
                                onClick={() => !readOnlyReason && setDeleteTarget({ type: 'value', name: value.name, value })}
                                data-testid="registry-delete-value"
                                className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted text-red-500 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                                aria-label={t('common:actions.delete')}
                                {...writeControl(t('common:actions.delete'))}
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

          {/* Status Bar */}
          <div className="flex items-center justify-between px-4 py-2 border-t bg-muted/10 text-xs text-muted-foreground">
            <span>{t('registryEditor.valueCount', { count: filteredValues.length })}</span>
            <span>{t('registryEditor.device', { id: deviceId })}</span>
          </div>
        </div>
      </div>

      {/* Modals */}
      <ValueEditorModal
        isOpen={showValueEditor}
        isNew={isNewValue}
        value={editingValue}
        takenNames={values.map((value) => value.name)}
        busy={writing}
        onClose={() => setShowValueEditor(false)}
        onSave={handleSaveValue}
      />

      <CreateKeyModal
        isOpen={showCreateKey}
        busy={writing}
        parentPath={fullPath}
        onClose={() => setShowCreateKey(false)}
        onCreate={handleCreateKey}
      />

      <ConfirmDeleteModal
        isOpen={deleteTarget !== null}
        busy={writing}
        title={deleteTarget?.type === 'key' ? t('registryEditor.deleteKey') : t('registryEditor.deleteValue')}
        message={
          deleteTarget?.type === 'key'
            ? t('registryEditor.deleteKeyConfirm', { name: deleteTarget.name })
            : t('registryEditor.deleteValueConfirm', { name: deleteTarget?.name || '' })
        }
        onClose={() => setDeleteTarget(null)}
        onConfirm={deleteTarget?.type === 'key' ? handleDeleteKey : handleDeleteValue}
      />
    </div>
  );
}
