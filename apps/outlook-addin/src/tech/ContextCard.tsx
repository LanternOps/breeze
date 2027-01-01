/**
 * Resolved-context card: the org (resolved automatically, or a manual
 * typeahead when there's no match), the contact candidate picker when
 * resolution was ambiguous, and the two honesty banners (header-degrade,
 * inbound-path). "Change" opens the same search over a resolved org, because
 * an automatic match can be wrong. The card never picks between several
 * contacts or orgs: every choice is the technician's, reported via the
 * callbacks. The pane tells it which contact is in effect.
 */
import { useEffect, useRef, useState } from 'react';
import { searchOrgs, type ContactCandidate, type OrgSummary } from './api';
import { samePerson } from './contactChoice';
import { describeError } from './messages';
import { useSignedOutGone } from './useSignedOutGone';

export interface ContextCardProps {
  org: { id: string; name: string } | null;
  orgSummary: OrgSummary | null;
  contacts: ContactCandidate[];
  headerCapable: boolean;
  inboundPathConfigured: boolean;
  onOrgSelected: (org: { id: string; name: string }) => void;
  onContactSelected?: (contact: ContactCandidate) => void;
  /** The contact in effect: the technician's choice, or the only match. */
  selectedContact?: ContactCandidate | null;
  /** The address fits contacts of several organizations, so none was chosen. */
  severalOrganizations?: boolean;
}

const SEARCH_DEBOUNCE_MS = 250;

function OrgSearch({
  onOrgSelected,
  autoFocus = false,
}: {
  onOrgSelected: (org: { id: string; name: string }) => void;
  autoFocus?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Array<{ id: string; name: string }>>([]);
  const [error, setError] = useState<string | null>(null);
  useSignedOutGone(setError);
  const [foundNone, setFoundNone] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestIdRef = useRef(0);

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  function handleChange(value: string): void {
    setQuery(value);
    setError(null);
    setFoundNone(false);
    requestIdRef.current += 1; // an answer to the earlier text is no answer to this one
    if (timerRef.current) clearTimeout(timerRef.current);
    const trimmed = value.trim();
    if (!trimmed) {
      setResults([]);
      return;
    }
    timerRef.current = setTimeout(() => {
      const requestId = ++requestIdRef.current;
      searchOrgs(trimmed)
        .then((res) => {
          if (requestId !== requestIdRef.current) return; // a newer keystroke superseded this one
          setResults(res.orgs);
          setFoundNone(res.orgs.length === 0);
        })
        .catch((err: unknown) => {
          if (requestId !== requestIdRef.current) return;
          setResults([]);
          setError(
            describeError(err, {
              failed: 'The organizations could not be searched.',
              forbidden: 'Your role may not look up organizations here.',
            }),
          );
        });
    }, SEARCH_DEBOUNCE_MS);
  }

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor="org-search-input" className="text-xs font-medium text-gray-600">
        Find organization
      </label>
      <input
        ref={inputRef}
        id="org-search-input"
        data-testid="org-search-input"
        type="text"
        value={query}
        onChange={(e) => handleChange(e.target.value)}
        placeholder="Search organizations…"
        className="rounded-md border border-gray-300 px-2 py-1 text-sm"
      />
      {error && (
        <span role="alert" data-testid="org-search-error" className="text-xs text-red-600">
          {error}
        </span>
      )}
      <span role="status" className="text-xs text-gray-600">
        {foundNone && <span data-testid="org-search-none">No organization found.</span>}
      </span>
      {results.length > 0 && (
        <ul data-testid="org-search-results" className="flex flex-col gap-1">
          {results.map((org) => (
            <li key={org.id}>
              <button
                type="button"
                data-testid={`org-search-result-${org.id}`}
                onClick={() => onOrgSelected(org)}
                className="w-full rounded-md border border-gray-200 px-2 py-1 text-left text-sm hover:bg-gray-50"
              >
                {org.name}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ContextCard({
  org,
  orgSummary,
  contacts,
  headerCapable,
  inboundPathConfigured,
  onOrgSelected,
  onContactSelected,
  selectedContact = null,
  severalOrganizations = false,
}: ContextCardProps) {
  const [changing, setChanging] = useState(false);
  const changeRef = useRef<HTMLButtonElement>(null);
  // The result the technician pressed is gone with the search: keep their place.
  const pickedRef = useRef(false);
  useEffect(() => {
    if (!pickedRef.current) return;
    pickedRef.current = false;
    changeRef.current?.focus();
  }, [org?.id, changing]);

  function handleOrgSelected(picked: { id: string; name: string }): void {
    pickedRef.current = true;
    setChanging(false);
    onOrgSelected(picked);
  }

  return (
    <div data-testid="context-card" className="flex flex-col gap-2 rounded-md border border-gray-200 p-3">
      {!headerCapable && (
        <div
          data-testid="tech-header-degrade-notice"
          className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800"
        >
          Thread matching limited on this Outlook version — matched by subject/sender
        </div>
      )}
      {!inboundPathConfigured && (
        <div
          data-testid="tech-inbound-path-notice"
          className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800"
        >
          Replies to this thread won&apos;t auto-attach — this partner has no connected inbound mailbox;
          re-link manually
        </div>
      )}

      {org ? (
        <div data-testid="context-card-org">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 break-words text-sm font-semibold text-gray-900">{org.name}</div>
            <button
              ref={changeRef}
              type="button"
              data-testid="org-change"
              aria-expanded={changing}
              aria-label={changing ? `Keep ${org.name}` : `Change the organization, now ${org.name}`}
              onClick={() => setChanging((v) => !v)}
              className="shrink-0 rounded-md border border-gray-300 px-2 py-0.5 text-xs hover:bg-gray-50"
            >
              {changing ? 'Keep' : 'Change'}
            </button>
          </div>
          {orgSummary && (
            <div className="text-xs text-gray-500">
              {orgSummary.siteCount} sites · {orgSummary.deviceCount} devices ·{' '}
              {orgSummary.openTicketCount} open tickets
            </div>
          )}
          {changing && (
            <div className="mt-2">
              <OrgSearch autoFocus onOrgSelected={handleOrgSelected} />
            </div>
          )}
        </div>
      ) : (
        <div data-testid="context-card-no-match" className="flex flex-col gap-2">
          <span className="text-sm text-gray-600">
            {severalOrganizations
              ? 'This address belongs to contacts of several organizations. Find the right one.'
              : 'No matching organization'}
          </span>
          <OrgSearch onOrgSelected={handleOrgSelected} />
        </div>
      )}

      {contacts.length === 1 && selectedContact && (
        <div data-testid="contact-only-match" className="text-xs text-gray-600">
          Contact: {selectedContact.name ?? selectedContact.email} (the only match in this organization)
        </div>
      )}
      {contacts.length > 1 && (
        <div
          role="group"
          aria-labelledby="contact-candidates-title"
          data-testid="contact-candidates"
          className="flex flex-col gap-1"
        >
          <span id="contact-candidates-title" className="text-xs font-medium text-gray-600">
            Which contact is this?
          </span>
          {contacts.map((contact) => {
            const chosen = samePerson(contact, selectedContact);
            return (
              <button
                key={`${contact.kind}-${contact.id}`}
                type="button"
                data-testid="contact-candidate"
                aria-pressed={chosen}
                onClick={() => onContactSelected?.(contact)}
                className={`rounded-md border px-2 py-1 text-left text-sm ${
                  chosen ? 'border-blue-600 bg-blue-50' : 'border-gray-200 hover:bg-gray-50'
                }`}
              >
                {contact.name ?? contact.email}{' '}
                <span className="text-xs text-gray-600">
                  ({contact.email}
                  {contact.kind === 'contact' && ', no portal login'})
                </span>
                {chosen && <span className="text-xs font-semibold text-blue-700"> ✓ Chosen</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
