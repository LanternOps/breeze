// Patches page hash grammar (spec 2026-10-18 §3.2.1):
//
//   #<tab>[/<selection>][&status=<compliance status>][&state=<vendor state>][&lane=<vendor>][&held=<ring id>][&ring=<ring id>][&patch=<patch id>][&job=<job id>]
//
// Tabs: compliance (default, empty hash), patches (`#patches/<patchId>` opens
// the details drawer), held-versions, rings, jobs, missing-apps, vendor-updates. `#compliance&status=failed` and
// `#status=failed` mean the same thing: the compliance tab is the default.
// `state` and `lane` are a link into the Vendor updates tab (#11074); the tab
// turns them into its device list's own filter (`vendor.filters`).
// `#patches&held=<ring id>` lists the patches that ring holds with no end date (#13079).
// `#compliance&patch=<patch id>` lists the devices missing that patch.
// `ring` is the ring chosen for the patches and compliance tabs.
// `#rings/<ring id>` and `#rings/new` open the ring editor in place of the tabs.
// `#patches/<patch id>&from-job=<job id>` is a patch opened from the results of a job, which leads back there when it cannot be shown.
// `job` is the patch job open over the tab. The list of its results keeps its search, filter, order, page and
// page size in `job.q`, `job.filters`, `job.sort`, `job.page` and `job.size`, which go when the job closes.
// The list of jobs keeps its own in `jobs.filters`, `jobs.page` and `jobs.size`.
// The list of rings keeps its search, order, page and page size in `rings.q`, `rings.sort`, `rings.page` and
// `rings.size`, also while the editor of a ring stands in its place.
// The patches list keeps its filter, search, sort, page and page size in `patches.filters`, `patches.q`,
// `patches.sort`, `patches.page` and `patches.size`; `patches.class=all` also lists the patches no device needs. `#patches&q=<text>` is the old form of its search:
// `adoptPatchListLink` turns it into `patches.q`.
// Built on the shared parser/writer in lib/hashParams.ts; writers preserve keys
// they don't own and parsers ignore unknown keys and invalid values.
import { OEM_DISPLAY_STATES, OEM_LANES, type OemDisplayState, type OemLane } from '@breeze/shared';
import type { FilterConditionGroup } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import { completeConditionsOnly } from '../shared/filter/completeConditionsOnly';
import { translateLegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import { patchListFilterSupports } from './patchListFilterQuery';

/** Prefix of the compliance device list's hash keys (`devices.filters`, `devices.sort`, …). */
export const COMPLIANCE_LIST_HASH_PREFIX = 'devices';

/** Prefix of the Vendor updates device list's hash keys (`vendor.filters`, …): its own, so the tabs never share a filter. */
export const VENDOR_UPDATES_LIST_HASH_PREFIX = 'vendor';

/** Prefix of the patches list's hash keys (`patches.filters`, `patches.sort`, …). */
export const PATCH_LIST_HASH_PREFIX = 'patches';

/** Prefix of the list of rings' hash keys (`rings.q`, `rings.sort`, …). */
export const RING_LIST_HASH_PREFIX = 'rings';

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

/** Whether the tab is narrowed to the ring its address names; an address without a tab is the compliance tab. */
export const carriesRing = (tab: PatchesTab | null): boolean => tab === null || tab === 'patches' || tab === 'compliance';

/** `hash` may carry the leading `#` or not (useHashState strips it). */
export function parsePatchesHash(hash: string): PatchesHashState {
  const { tab, selection, params } = parseHashGrammar(hash, PATCHES_TABS);
  const held = params.held?.[0];
  const ring = params.ring?.[0];
  // The tab's own filter: on any other tab it means nothing.
  const heldRingId = tab === 'patches' && held && UUID.test(held) ? held : null;
  return {
    tab: tab as PatchesTab | null,
    selection,
    status: pickStatus(params.status),
    vendorState: pickFrom(VENDOR_UPDATE_STATES, params.state),
    vendorLane: pickFrom(OEM_LANES, params.lane),
    heldRingId,
    ringId: heldRingId ?? (carriesRing(tab as PatchesTab | null) && ring && UUID.test(ring) ? ring : null),
    // The compliance tab's own filter, which is also the tab of a hash that names none.
    missingPatch: tab === null || tab === 'compliance' ? pickMissingPatch(hash) : null,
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
 * So is the patches list's filter, on every tab: its fields are the catalog's.
 */
export function orgAgnosticPatchesHash(hash: string): string | null {
  const kept = orgAgnosticHashWithoutPatchList(hash);
  const filter = orgAgnosticPatchListFilter(hash);
  return filter ? `${kept ?? 'compliance'}&${filter}` : kept;
}

/** The patches list's filter as its hash segment. One the list refuses can name anything: it goes, and the list goes on holding. */
function orgAgnosticPatchListFilter(hash: string): string | null {
  const unreadable = unreadableSegment(hash, PATCH_LIST_HASH_PREFIX);
  if (unreadable) return unreadable;
  const { filter } = parseListHash(hash, PATCH_LIST_OPTIONS);
  if (!filter) return null;
  const value = patchListFilterSupports((key) => key)(filter).ok ? encodeListFilter(filter) : 'old:filter';
  return `${PATCH_LIST_HASH_PREFIX}.filters=${encodeURIComponent(value)}`;
}

function orgAgnosticHashWithoutPatchList(hash: string): string | null {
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
  /** The patch job whose results the link stands in: the way back when the patch cannot be shown. */
  fromJobId?: string | null;
}

/** A link to the patches tab: the open patch's details, the ring, and whether only its indefinitely held patches are listed. */
export function encodePatchListHash(state: PatchListHashState): string {
  const tab = state.patchId ? `#patches/${encodeURIComponent(state.patchId)}` : '#patches';
  return writeHashKeys(tab, {
    held: state.heldRingId ? [state.heldRingId] : null,
    ring: state.ringId && !state.heldRingId ? [state.ringId] : null,
    [FROM_JOB_KEY]: state.fromJobId ? [state.fromJobId] : null,
  }, PATCHES_TABS);
}

const FROM_JOB_KEY = 'from-job';

/** The patch job that a link to a patch came from (`encodePatchListHash`), or null. */
export function fromJobInHash(hash: string): string | null {
  const id = parseHashGrammar(hash, PATCHES_TABS).params[FROM_JOB_KEY]?.[0];
  return id && UUID.test(id) ? id : null;
}

const PATCH_LIST_OPTIONS = { hashPrefix: PATCH_LIST_HASH_PREFIX, knownTabs: PATCHES_TABS };
const OLD_PATCH_LIST_LINK = { ...PATCH_LIST_OPTIONS, legacyKeys: { q: (values: string[]) => ({ search: values.join(',') }) } };

const segmentsOf = (hash: string): string[] => hash.replace(/^#/, '').split('&').filter((segment) => segment !== '');
const isPatchListKey = (segment: string): boolean => segment.startsWith(`${PATCH_LIST_HASH_PREFIX}.`);
const isPageKey = (segment: string): boolean => segment.startsWith(`${PATCH_LIST_HASH_PREFIX}.page=`);
const isRingListKey = (segment: string): boolean => segment.startsWith(`${RING_LIST_HASH_PREFIX}.`);
const isRingKey = (segment: string): boolean => /^(ring|held)=/.test(segment);
const joined = (segments: string[]): string => (segments.length > 0 ? `#${segments.join('&')}` : '');

/** The address with the details of `patchId` open, or closed for null; every key stays as it is. */
export function withOpenPatch(hash: string, patchId: string | null): string {
  // The way back to a job belongs to the one patch that was opened from it.
  const segments = segmentsOf(hash).filter((segment) => !segment.startsWith(`${FROM_JOB_KEY}=`));
  const rest = parseHashGrammar(hash, PATCHES_TABS).tab === null ? segments : segments.slice(1);
  return joined([patchId ? `patches/${encodeURIComponent(patchId)}` : 'patches', ...rest]);
}

/**
 * The address of another tab. The ring goes with the user between the two tabs
 * it narrows, and the patches list keeps its filter, search and sort for the way
 * back; the page of rows is a place in a list that starts again.
 */
export function withPatchesTab(hash: string, tab: PatchesTab, ringId: string | null): string {
  return joined([
    ...(tab === 'compliance' ? [] : [tab]),
    ...(ringId && carriesRing(tab) ? [`ring=${encodeURIComponent(ringId)}`] : []),
    ...segmentsOf(hash).filter((segment) => (isPatchListKey(segment) && !isPageKey(segment)) || (tab === 'rings' && isRingListKey(segment))),
  ]);
}

/** The address with another ring, or none, chosen; the rows are others, so their page goes. */
export function withRing(hash: string, ringId: string | null): string {
  return writeHashKeys(hash, { held: null, ring: ringId ? [ringId] : null, [`${PATCH_LIST_HASH_PREFIX}.page`]: null }, PATCHES_TABS);
}

/**
 * The address of a link that was followed, as the page keeps it. The old `q` of the patches
 * tab becomes the list's own search. A link that says nothing of the patches list, to
 * one patch or to another tab, leaves the list as it was in `before`, the address it was
 * followed from. A link to the list itself (`#patches`, `#patches&held=…`) shows what it says and no less.
 */
export function adoptPatchListLink(hash: string, before: string | null): string {
  const { tab, selection } = parseHashGrammar(hash, PATCHES_TABS);
  const next = tab === 'patches' ? translateLegacyFilterKeys(hash, OLD_PATCH_LIST_LINK) : hash;
  const segments = segmentsOf(next);
  if (before === null || segments.some(isPatchListKey)) return next;
  if (tab === 'patches' && selection === null) return next;
  // An anchor of the document, no address of this page.
  if (tab === null && segments.length > 0 && !segments[0]!.includes('=')) return next;

  const view = segmentsOf(before).filter(isPatchListKey);
  const withoutPage = view.filter((segment) => !isPageKey(segment));
  if (tab !== 'patches') return joined([...segments, ...withoutPage]);
  const from = parsePatchesHash(before);
  const to = parsePatchesHash(next);
  // A patch opened over the list on screen keeps its ring too, unless the link names one.
  const ring = from.tab === 'patches' && !segments.some(isRingKey) ? segmentsOf(before).filter(isRingKey) : [];
  const sameRows = from.tab === 'patches' && (ring.length > 0 || (from.ringId === to.ringId && from.heldRingId === to.heldRingId));
  return joined([...segments, ...ring, ...(sameRows ? view : withoutPage)]);
}

const isPlainId = (value: string): boolean => /^[\w-]+$/.test(value);

/** The patch job open over the tab, on any tab; null when none is, or the value cannot be an id. */
export function openJobFromHash(hash: string): string | null {
  const id = parseHashGrammar(hash, PATCHES_TABS).params.job?.[0];
  return id && isPlainId(id) ? id : null;
}

/** Prefix of the hash keys of the open job's results (`job.filters`, `job.sort`, …). */
export const JOB_RESULTS_HASH_PREFIX = 'job';

/** The address with a patch job open, or closed for null. The view of the results of the job before goes; every other key stays. */
export function withOpenJob(hash: string, jobId: string | null): string {
  if (jobId !== null && openJobFromHash(hash) === jobId) return hash;
  const { params } = parseHashGrammar(hash, PATCHES_TABS);
  const view = Object.keys(params).filter((key) => key.startsWith(`${JOB_RESULTS_HASH_PREFIX}.`));
  return writeHashKeys(hash, { ...Object.fromEntries(view.map((key) => [key, null])), job: jobId ? [jobId] : null }, PATCHES_TABS);
}

/** Prefix of the hash keys of the list of jobs (`jobs.filters`, `jobs.page`, …). */
export const JOBS_LIST_HASH_PREFIX = 'jobs';

/**
 * The address of the list of jobs with its page size. The list writes the size
 * itself, so a page without one is a link from when each page had 25 jobs.
 */
export function withJobsPageSize(hash: string): string {
  const { params } = parseHashGrammar(hash, PATCHES_TABS);
  if (params[`${JOBS_LIST_HASH_PREFIX}.page`] === undefined || params[`${JOBS_LIST_HASH_PREFIX}.size`] !== undefined) return hash;
  return writeHashKeys(hash, { [`${JOBS_LIST_HASH_PREFIX}.size`]: ['25'] }, PATCHES_TABS);
}

/** An address of the list of jobs that does not name its page size. */
export function jobsListHasNoSize(hash: string): boolean {
  const { tab, params } = parseHashGrammar(hash, PATCHES_TABS);
  return tab === 'jobs' && params[`${JOBS_LIST_HASH_PREFIX}.size`] === undefined;
}

/** The ring editor's subject in the address of a ring that does not exist yet. */
export const NEW_RING = 'new';

/** The ring whose editor is open (`NEW_RING` for one that is being made), or null. */
export function ringEditorFromHash(hash: string): string | null {
  const { tab, selection } = parseHashGrammar(hash, PATCHES_TABS);
  return tab === 'rings' ? selection : null;
}

/** A link to the ring editor, or to the list of rings for null. `hash`: the address it is followed from, whose view of the list stays. */
export function withRingEditor(ringId: string | null, hash = ''): string {
  return joined([ringId ? `rings/${encodeURIComponent(ringId)}` : 'rings', ...segmentsOf(hash).filter(isRingListKey)]);
}
