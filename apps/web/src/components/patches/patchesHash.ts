// Patches page hash grammar (spec 2026-10-18 §3.2.1):
//
//   #<tab>[/<selection>][&status=<compliance status>][&state=<vendor state>][&lane=<vendor>][&held=<ring id>][&ring=<ring id>][&patch=<patch id>][&q=<text>]
//
// Tabs: compliance (default, empty hash), patches (`#patches/<patchId>` opens
// the details drawer), held-versions, rings, jobs, missing-apps, vendor-updates. `#compliance&status=failed` and
// `#status=failed` mean the same thing: the compliance tab is the default.
// `state` and `lane` are a link into the Vendor updates tab (#11074); the tab
// turns them into its device list's own filter (`vendor.filters`).
// `#patches&held=<ring id>` lists the patches that ring holds with no end date (#13079).
// `#compliance&patch=<patch id>` lists the devices missing that patch.
// `ring` is the ring chosen for the patches and compliance tabs, `q` the patches tab's search text.
// Built on the shared parser/writer in lib/hashParams.ts; writers preserve keys
// they don't own and parsers ignore unknown keys and invalid values.
import { OEM_DISPLAY_STATES, OEM_LANES, type OemDisplayState, type OemLane } from '@breeze/shared';
import type { FilterConditionGroup } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import { completeConditionsOnly } from '../shared/filter/completeConditionsOnly';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';

/** Prefix of the compliance device list's hash keys (`devices.filters`, `devices.sort`, …). */
export const COMPLIANCE_LIST_HASH_PREFIX = 'devices';

/** Prefix of the Vendor updates device list's hash keys (`vendor.filters`, …): its own, so the tabs never share a filter. */
export const VENDOR_UPDATES_LIST_HASH_PREFIX = 'vendor';

export const PATCHES_TABS = ['rings', 'patches', 'held-versions', 'compliance', 'jobs', 'missing-apps', 'vendor-updates'] as const;
export type PatchesTab = (typeof PATCHES_TABS)[number];

/**
 * The compliance device-list filters, as both the hash and the
 * `GET /patches/compliance?status=` param spell them. `all` is the absence of
 * the key.
 */
export const COMPLIANCE_STATUS_FILTERS = [
  'needs-patches',
  'not-scanned',
  'compliant',
  'failed',
  'critical',
  'reboot',
  'third-party',
] as const;
export type ComplianceStatusFilter = (typeof COMPLIANCE_STATUS_FILTERS)[number];

export const VENDOR_UPDATE_STATES = OEM_DISPLAY_STATES;
export type VendorUpdateState = OemDisplayState;

export interface PatchesHashState {
  tab: PatchesTab | null;
  selection: string | null;
  status: ComplianceStatusFilter | null;
  vendorState: VendorUpdateState | null;
  vendorLane: OemLane | null;
  /** The ring whose indefinitely held patches the patches tab lists. */
  heldRingId: string | null;
  /** The ring the patches and compliance tabs are narrowed to; a `held` link names it too. */
  ringId: string | null;
  /** The patch whose missing devices the compliance tab lists; `id` is null when the link names none that can be read. */
  missingPatch: MissingPatch | null;
  /** The patches tab's search text. */
  search: string;
}

/** The compliance tab's `patch` key. A null `id` is a link that says "one patch" and not which: never "all devices". */
export interface MissingPatch {
  id: string | null;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function pickStatus(values: string[] | undefined): ComplianceStatusFilter | null {
  const first = values?.[0];
  return first && (COMPLIANCE_STATUS_FILTERS as readonly string[]).includes(first)
    ? (first as ComplianceStatusFilter)
    : null;
}

function pickFrom<T extends string>(vocabulary: readonly T[], values: string[] | undefined): T | null {
  const first = values?.[0];
  return first && (vocabulary as readonly string[]).includes(first) ? (first as T) : null;
}

const isPatchKey = (segment: string): boolean => segment === 'patch' || segment.startsWith('patch=');

/** Read from the raw segments: the shared parser drops a key without a value, which here is a broken link. */
function pickMissingPatch(hash: string): MissingPatch | null {
  const segments = hash.replace(/^#/, '').split('&').filter(isPatchKey);
  if (segments.length === 0) return null;
  const id = segments.length === 1 ? segments[0]!.slice('patch='.length) : '';
  return { id: UUID.test(id) ? id : null };
}

/** `hash` may carry the leading `#` or not (useHashState strips it). */
export function parsePatchesHash(hash: string): PatchesHashState {
  const { tab, selection, params } = parseHashGrammar(hash, PATCHES_TABS);
  const held = params.held?.[0];
  const ring = params.ring?.[0];
  // The tab's own filter: on any other tab it means nothing.
  const heldRingId = tab === 'patches' && held && UUID.test(held) ? held : null;
  const ringTab = tab === null || tab === 'patches' || tab === 'compliance';
  return {
    tab: tab as PatchesTab | null,
    selection,
    status: pickStatus(params.status),
    vendorState: pickFrom(VENDOR_UPDATE_STATES, params.state),
    vendorLane: pickFrom(OEM_LANES, params.lane),
    heldRingId,
    ringId: heldRingId ?? (ringTab && ring && UUID.test(ring) ? ring : null),
    // The compliance tab's own filter, which is also the tab of a hash that names none.
    missingPatch: tab === null || tab === 'compliance' ? pickMissingPatch(hash) : null,
    // The writer escapes a comma in the text; an unescaped one is still part of it.
    search: tab === 'patches' ? (params.q ?? []).join(',') : '',
  };
}

/** A list filter that cannot be read, as its hash segment: it names nothing of the organization, and without it the next one's whole list would load. */
function unreadableSegment(hash: string, hashPrefix: string): string | null {
  const { unreadableFilter } = parseListHash(hash, { hashPrefix, knownTabs: PATCHES_TABS });
  return unreadableFilter === undefined ? null : `${hashPrefix}.filters=${encodeURIComponent(unreadableFilter)}`;
}

/**
 * A filter the list holds because a condition in it has no value (`DeviceListView`),
 * when it is not kept: the next organization's list holds too, without what the filter names.
 */
function heldSegment(hash: string, hashPrefix: string): string | null {
  const { unreadableFilter } = parseListHash(hash, { hashPrefix, knownTabs: PATCHES_TABS });
  return unreadableFilter === undefined && heldFilterValue(hash, hashPrefix) ? `${hashPrefix}.filters=${encodeURIComponent('old:filter')}` : null;
}

/**
 * The link value of a filter the list holds: one that cannot be read, or one with a condition
 * without a value. A link's own `status=` or `state=` does not take its place.
 */
export function heldFilterValue(hash: string, hashPrefix: string): string | undefined {
  const { filter, unreadableFilter } = parseListHash(hash, { hashPrefix, knownTabs: PATCHES_TABS });
  if (unreadableFilter !== undefined) return unreadableFilter;
  return filter && !completeConditionsOnly('')(filter).ok ? encodeListFilter(filter) : undefined;
}

/**
 * The compliance list's filter when it means the same in every organization:
 * only conditions on patch state. One that names a site, a group or an
 * organization, or any other field, is not kept.
 */
function orgAgnosticListFilter(hash: string): FilterConditionGroup | null {
  const { filter } = parseListHash(hash, { hashPrefix: COMPLIANCE_LIST_HASH_PREFIX, knownTabs: PATCHES_TABS });
  if (!filter) return null;
  const kept = filter.conditions.every(
    (condition) =>
      !('conditions' in condition) &&
      (condition.field.startsWith('patch.') || condition.field === 'system.rebootRequired'),
  );
  return kept ? filter : null;
}

/** The Vendor updates list's filter when it names only the projection's fields (fixed vocabularies and dates). */
function orgAgnosticVendorListFilter(hash: string): FilterConditionGroup | null {
  const { filter } = parseListHash(hash, { hashPrefix: VENDOR_UPDATES_LIST_HASH_PREFIX, knownTabs: PATCHES_TABS });
  if (!filter) return null;
  const kept = filter.conditions.every(
    (condition) => !('conditions' in condition) && condition.field.startsWith('oemUpdate.'),
  );
  return kept ? filter : null;
}

/**
 * The part of a Patches hash that survives a header org switch (#10083), with
 * no leading `#`, or null when there is nothing to keep. Rebuilt from an
 * allow-list rather than trimmed: the tab, the compliance status filter (or the
 * device list's filter when it names only patch state) and the
 * Vendor updates filters (fixed vocabularies) mean the same thing in every org; the
 * `/<selection>` slot (a patch id from the details drawer) and any key this page
 * does not own are dropped, because they name things in the org being left.
 * A filter that cannot be read is kept as it is, so the list goes on holding.
 * The patch whose missing devices are listed is kept: the patch catalog is shared by every organization.
 */
export function orgAgnosticPatchesHash(hash: string): string | null {
  const { missingPatch } = parsePatchesHash(hash);
  const tabHash = orgAgnosticTabHash(hash);
  const kept = missingPatch ? `${tabHash ?? 'compliance'}&patch=${missingPatch.id ?? 'unreadable'}` : tabHash;
  // Rings belong to the partner, so the chosen one means the same in every organization.
  const { ringId } = parsePatchesHash(hash);
  if (!ringId) return kept;
  return writeHashKeys(`#${kept ?? 'compliance'}`, { ring: [ringId] }, PATCHES_TABS).slice(1);
}

function orgAgnosticTabHash(hash: string): string | null {
  const { tab } = parsePatchesHash(hash);
  if (tab === null || tab === 'compliance') {
    const unreadable = unreadableSegment(hash, COMPLIANCE_LIST_HASH_PREFIX);
    if (unreadable) return `compliance&${unreadable}`;
  }
  const listFilter = tab === null || tab === 'compliance' ? orgAgnosticListFilter(hash) : null;
  if (listFilter) return `compliance&${COMPLIANCE_LIST_HASH_PREFIX}.filters=${encodeListFilter(listFilter)}`;
  if (tab === null || tab === 'compliance') {
    const held = heldSegment(hash, COMPLIANCE_LIST_HASH_PREFIX);
    if (held) return `compliance&${held}`;
  }
  // A status link the list has not adopted yet; one it does not know is kept too, so the list goes on holding.
  const linked = parseHashGrammar(hash, PATCHES_TABS).params.status?.filter((value) => value !== 'all') ?? [];
  const keptTab = tab ?? (linked.length > 0 ? 'compliance' : null);
  if (!keptTab) return null;
  if (keptTab === 'vendor-updates') {
    const unreadable = unreadableSegment(hash, VENDOR_UPDATES_LIST_HASH_PREFIX);
    if (unreadable) return `${keptTab}&${unreadable}`;
    const vendorFilter = orgAgnosticVendorListFilter(hash);
    if (vendorFilter) return `${keptTab}&${VENDOR_UPDATES_LIST_HASH_PREFIX}.filters=${encodeListFilter(vendorFilter)}`;
    const held = heldSegment(hash, VENDOR_UPDATES_LIST_HASH_PREFIX);
    if (held) return `${keptTab}&${held}`;
    // A link not adopted yet (the tab adopts it when it opens, and holds on a value it does not know).
    const { params } = parseHashGrammar(hash, PATCHES_TABS);
    return writeHashKeys(`#${keptTab}`, { state: params.state ?? null, lane: params.lane ?? null }, PATCHES_TABS).slice(1);
  }
  // The status is a compliance-tab filter; on any other tab it means nothing.
  if (keptTab !== 'compliance' || linked.length === 0) return keptTab;
  return writeHashKeys('#compliance', { status: linked }, PATCHES_TABS).slice(1);
}

/** A standalone compliance-tab hash for a link: `#compliance[&status=…]`. */
export function encodePatchesHash(state: { status?: ComplianceStatusFilter }): string {
  return writeHashKeys('#compliance', { status: state.status ? [state.status] : null }, PATCHES_TABS);
}

/** The compliance tab listing the devices missing one patch, in the ring the page is narrowed to. */
export function encodeMissingPatchHash(state: { patchId: string; ringId?: string | null }): string {
  return writeHashKeys('#compliance', { ring: state.ringId ? [state.ringId] : null, patch: [state.patchId] }, PATCHES_TABS);
}

/** The hash without the patch filter; every other key stays. */
export function withoutMissingPatch(hash: string): string {
  return `#${hash.replace(/^#/, '').split('&').filter((segment) => !isPatchKey(segment)).join('&')}`;
}

export interface PatchListHashState {
  patchId?: string | null;
  ringId?: string | null;
  /** Names the ring itself, so `ringId` is then left out. */
  heldRingId?: string | null;
  search?: string;
}

/** A patches-tab hash: the open patch's details, the ring, whether only its indefinitely held patches are listed, and the search text. */
export function encodePatchListHash(state: PatchListHashState): string {
  const tab = state.patchId ? `#patches/${encodeURIComponent(state.patchId)}` : '#patches';
  return writeHashKeys(tab, {
    held: state.heldRingId ? [state.heldRingId] : null,
    ring: state.ringId && !state.heldRingId ? [state.ringId] : null,
    q: state.search ? [state.search] : null,
  }, PATCHES_TABS);
}
