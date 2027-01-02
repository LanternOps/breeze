import { useMemo, useState, useRef, useEffect, type KeyboardEvent } from 'react';

export type AccessOption = {
  id: string;
  name: string;
};

type AccessPickerProps = {
  /** Prefix for element ids and test ids: `<prefix>-search`, `<prefix>-options`. */
  idPrefix: string;
  options: AccessOption[];
  selectedIds: string[];
  onChange: (selectedIds: string[]) => void;
  searchPlaceholder: string;
  /** Shown when there is nothing to pick from. */
  emptyLabel: string;
  /** Shown when the search matches nothing. */
  noMatchLabel: string;
  removeLabel: (name: string) => string;
  /** The id of the text that says why the choice was refused, while there is one. */
  errorId?: string;
};

/**
 * The chips and search list that limit a member to some of the organizations
 * (`OrgAccessFields`) or some of the sites (`SiteAccessFields`).
 */
export default function AccessPicker({
  idPrefix,
  options,
  selectedIds,
  onChange,
  searchPlaceholder,
  emptyLabel,
  noMatchLabel,
  removeLabel,
  errorId
}: AccessPickerProps) {
  const [search, setSearch] = useState('');
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const matches = useMemo(
    () =>
      options.filter(
        option =>
          !selectedIds.includes(option.id) &&
          option.name.toLowerCase().includes(search.toLowerCase())
      ),
    [options, selectedIds, search]
  );

  // #9602: the list opens on explicit intent only (click, typing, ArrowDown),
  // never on focus. `add` returns focus to the input so the next pick is one
  // keystroke away; with an onFocus opener that programmatic focus re-opened
  // the list in the same update, and the open list sat over the dialog footer
  // so a click meant for "Send Invite" granted another organization.
  const add = (id: string) => {
    onChange([...selectedIds, id]);
    setSearch('');
    setDropdownOpen(false);
    searchRef.current?.focus();
  };

  // On the wrapper, so Escape also works while an option button has focus.
  const handlePickerKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' && dropdownOpen) {
      // Close the list only; keep the enclosing dialog open.
      e.preventDefault();
      e.stopPropagation();
      setDropdownOpen(false);
      searchRef.current?.focus();
    }
  };

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' && !dropdownOpen) {
      e.preventDefault();
      setDropdownOpen(true);
    }
  };

  const remove = (id: string) => {
    onChange(selectedIds.filter(selected => selected !== id));
  };

  // Close dropdown on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  return (
    <>
      {/* Selected chips */}
      {selectedIds.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {selectedIds.map(id => {
            const option = options.find(o => o.id === id);
            return (
              <span
                key={id}
                className="inline-flex items-center gap-1 rounded-md bg-primary/10 px-2 py-1 text-xs font-medium text-primary"
              >
                {option?.name ?? id}
                <button
                  type="button"
                  data-testid={`${idPrefix}-remove-${id}`}
                  onClick={() => remove(id)}
                  className="ml-0.5 rounded-sm hover:text-destructive"
                  aria-label={removeLabel(option?.name ?? id)}
                >
                  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-3.5 w-3.5">
                    <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
                  </svg>
                </button>
              </span>
            );
          })}
        </div>
      )}
      {/* Search input + dropdown */}
      <div ref={dropdownRef} className="relative" onKeyDown={handlePickerKeyDown}>
        <input
          id={`${idPrefix}-search`}
          data-testid={`${idPrefix}-search`}
          ref={searchRef}
          type="text"
          value={search}
          onChange={e => {
            setSearch(e.target.value);
            setDropdownOpen(true);
          }}
          onClick={() => setDropdownOpen(true)}
          onKeyDown={handleSearchKeyDown}
          placeholder={searchPlaceholder}
          aria-invalid={errorId ? true : undefined}
          aria-describedby={errorId}
          className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
        {dropdownOpen && (
          // In the document flow, not `absolute`: an overlay could sit over
          // the dialog's footer buttons (#9602). The dialog scrolls instead.
          <div
            data-testid={`${idPrefix}-options`}
            className="mt-1 max-h-48 w-full overflow-auto rounded-md border bg-card shadow-md"
          >
            {matches.length === 0 ? (
              <p className="px-3 py-2 text-sm text-muted-foreground">
                {options.length === 0 ? emptyLabel : noMatchLabel}
              </p>
            ) : (
              matches.map(option => (
                <button
                  key={option.id}
                  data-testid={`${idPrefix}-option-${option.id}`}
                  type="button"
                  // Keep focus in the search input across the pick.
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => add(option.id)}
                  className="w-full px-3 py-2 text-left text-sm hover:bg-muted transition-colors"
                >
                  {option.name}
                </button>
              ))
            )}
          </div>
        )}
      </div>
    </>
  );
}
