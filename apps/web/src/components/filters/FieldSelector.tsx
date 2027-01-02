import { useState, useMemo, useRef, useEffect } from 'react';
import { ChevronDown, Search } from 'lucide-react';
import type { FilterFieldDefinition, FilterFieldCategory } from '@breeze/shared';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useTranslation } from 'react-i18next';

interface FieldSelectorProps {
  value: string;
  onChange: (fieldKey: string) => void;
  fields: FilterFieldDefinition[];
  className?: string;
}

/** Headings for the device catalog's categories, for definitions that carry no `categoryLabel`. */
const CATEGORY_LABELS: Record<FilterFieldCategory, string> = {
  core: 'Device',
  os: 'Operating System',
  hardware: 'Hardware',
  network: 'Network',
  metrics: 'Metrics',
  software: 'Software',
  hierarchy: 'Hierarchy',
  custom: 'Custom Fields',
  computed: 'Computed',
  patches: 'Patches'
};

const CATEGORY_ORDER: FilterFieldCategory[] = [
  'core',
  'os',
  'hardware',
  'network',
  'metrics',
  'software',
  'hierarchy',
  'custom',
  'computed',
  'patches'
];

const isDeviceCategory = (category: string): category is FilterFieldCategory =>
  (CATEGORY_ORDER as readonly string[]).includes(category);

/** Fields by category: the device categories in their own order, then any other as its fields come. */
export function groupFieldsByCategory(fields: readonly FilterFieldDefinition[]): Array<[string, FilterFieldDefinition[]]> {
  const groups = new Map<string, FilterFieldDefinition[]>();
  for (const field of fields) groups.set(field.category, [...(groups.get(field.category) ?? []), field]);
  const order = [...CATEGORY_ORDER, ...[...groups.keys()].filter((c) => !isDeviceCategory(c))];
  return order.flatMap((category) => {
    const members = groups.get(category);
    return members ? [[category, members] as [string, FilterFieldDefinition[]]] : [];
  });
}

/** A category's heading: the one its fields carry, else the device catalog's. */
export function fieldCategoryHeading(category: string, members: readonly FilterFieldDefinition[]): string {
  return members.find((f) => f.categoryLabel)?.categoryLabel ?? (isDeviceCategory(category) ? CATEGORY_LABELS[category] : category);
}

export function FieldSelector({
  value,
  onChange,
  fields,
  className = ''
}: FieldSelectorProps) {
  const { t } = useTranslation('common');
  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const dropdownRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const selectedField = useMemo(() => {
    return fields.find(f => f.key === value);
  }, [fields, value]);

  const groupedFields = useMemo(() => {
    const filtered = searchQuery
      ? fields.filter(f =>
          f.label.toLowerCase().includes(searchQuery.toLowerCase()) ||
          f.key.toLowerCase().includes(searchQuery.toLowerCase())
        )
      : fields;

    return groupFieldsByCategory(filtered);
  }, [fields, searchQuery]);

  // Close dropdown when clicking outside (shared hook).
  useClickOutside(isOpen, dropdownRef, () => {
    setIsOpen(false);
    setSearchQuery('');
  });

  // Focus search input when dropdown opens
  useEffect(() => {
    if (isOpen && inputRef.current) {
      inputRef.current.focus();
    }
  }, [isOpen]);

  const handleSelect = (fieldKey: string) => {
    onChange(fieldKey);
    setIsOpen(false);
    setSearchQuery('');
  };

  return (
    <div ref={dropdownRef} className={`relative ${className}`}>
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        data-testid="condition-field-button"
        className="flex w-48 items-center justify-between rounded-md border bg-background px-3 py-2 text-sm hover:bg-muted"
      >
        <span className="truncate">{selectedField?.label || t('filters.selectField')}</span>
        <ChevronDown className="h-4 w-4 text-muted-foreground shrink-0" />
      </button>

      {isOpen && (
        <div className="absolute top-full left-0 z-50 mt-1 w-72 rounded-md border bg-popover shadow-lg">
          <div className="p-2 border-b">
            <div className="relative">
              <Search className="absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                ref={inputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                aria-label={t('filters.searchFields')}
                placeholder={t('filters.searchFields')}
                className="h-8 w-full rounded-md border bg-background pl-8 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
          </div>

          <div className="max-h-72 overflow-y-auto p-1">
            {groupedFields.length === 0 ? (
              <div className="px-3 py-2 text-sm text-muted-foreground">
                {t('filters.noFields')}
              </div>
            ) : (
              groupedFields.map(([category, categoryFields]) => {
                return (
                  <div key={category}>
                    <div className="px-2 py-1.5 text-xs font-semibold text-muted-foreground">
                      {fieldCategoryHeading(category, categoryFields)}
                    </div>
                    {categoryFields.map((field) => (
                      <button
                        key={field.key}
                        type="button"
                        onClick={() => handleSelect(field.key)}
                        data-testid={`condition-field-${field.key}`}
                        className={`flex w-full items-start gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-muted ${
                          field.key === value ? 'bg-muted' : ''
                        }`}
                      >
                        <div className="flex-1 min-w-0">
                          <div className="font-medium truncate">{field.label}</div>
                          {field.description && (
                            <div className="text-xs text-muted-foreground truncate">
                              {field.description}
                            </div>
                          )}
                        </div>
                        {field.computed && (
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {t('filters.computed')}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default FieldSelector;
