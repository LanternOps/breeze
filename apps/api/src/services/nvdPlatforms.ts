/**
 * The platforms an NVD match applies to (#15185).
 *
 * NVD states a platform in two ways: a second node in an `AND` configuration
 * (Chrome `AND` `cpe:2.3:o:google:android`), or the target_sw field of the
 * vulnerable CPE itself (`cpe:2.3:a:zoom:zoom:*:*:*:*:*:android:*:*`).
 *
 * `null` means "no limit". Anything not recognised here is `null` too: a finding
 * too many is visible, a finding wrongly dropped is not.
 */

/** Values of devices.os_type. */
export type AgentPlatform = 'windows' | 'macos' | 'linux';

/** `[]` = only platforms Breeze has no agent for (Android, iOS, ChromeOS). */
export type PlatformLimit = AgentPlatform[] | null;

type JsonObject = Record<string, unknown>;

const PLATFORM_ORDER: readonly AgentPlatform[] = ['windows', 'macos', 'linux'];

const OS_PRODUCTS: ReadonlyMap<string, AgentPlatform[]> = new Map<string, AgentPlatform[]>([
  ['apple:macos', ['macos']],
  ['apple:mac_os', ['macos']],
  ['apple:mac_os_x', ['macos']],
  ['linux:linux_kernel', ['linux']],
  ['google:android', []],
  ['google:chrome_os', []],
  ['apple:iphone_os', []],
  ['apple:ipados', []],
]);

const TARGET_SOFTWARE: ReadonlyMap<string, AgentPlatform[]> = new Map<string, AgentPlatform[]>([
  ['windows', ['windows']],
  ['macos', ['macos']],
  ['mac_os', ['macos']],
  ['mac_os_x', ['macos']],
  ['linux', ['linux']],
  ['linux_kernel', ['linux']],
  ['android', []],
  ['chrome_os', []],
  ['iphone_os', []],
  ['ipados', []],
]);

function asObjects(value: unknown): JsonObject[] {
  return Array.isArray(value)
    ? value.filter((v): v is JsonObject => Boolean(v) && typeof v === 'object' && !Array.isArray(v))
    : [];
}

/** CPE 2.3 fields; colons inside a field are backslash-escaped. */
function cpeFields(criteria: unknown): string[] {
  return typeof criteria === 'string' ? criteria.split(/(?<!\\):/) : [];
}

function inOrder(platforms: Iterable<AgentPlatform>): AgentPlatform[] {
  const set = new Set(platforms);
  return PLATFORM_ORDER.filter((p) => set.has(p));
}

function osPlatforms(criteria: unknown): PlatformLimit {
  const [, , part, vendor, product] = cpeFields(criteria);
  if (part !== 'o' || !vendor || !product) return null;
  // windows, windows_10_22h2, windows_server_2022, ... but not windows_phone.
  if (vendor === 'microsoft' && /^windows(?!_(phone|mobile|ce)(_|$))(_|$)/.test(product)) return ['windows'];
  return OS_PRODUCTS.get(`${vendor}:${product}`) ?? null;
}

/** Applies on either: no limit wins. */
export function eitherPlatform(a: PlatformLimit, b: PlatformLimit): PlatformLimit {
  return a === null || b === null ? null : inOrder([...a, ...b]);
}

/**
 * Must satisfy all: the platforms every limit names. Limits that name desktop
 * platforms but share none contradict each other, which sets no limit. They are
 * compared together, not in pairs, so that a later limit cannot undo that.
 */
export function everyPlatform(limits: PlatformLimit[]): PlatformLimit {
  const stated = limits.filter((l) => l !== null);
  if (stated.length === 0) return null;
  const desktop = stated.filter((l) => l.length > 0);
  const shared = PLATFORM_ORDER.filter((p) => desktop.every((l) => l.includes(p)));
  if (shared.length === 0) return null;
  return desktop.length < stated.length ? [] : shared;
}

/** What a node says about the platform, when it is a plain "running on" list. */
function nodePlatforms(node: JsonObject): PlatformLimit {
  const matches = asObjects(node.cpeMatch);
  if (matches.length === 0 || node.negate === true) return null;
  if (matches.length > 1 && node.operator !== 'OR') return null;
  if (matches.some((m) => m.vulnerable !== false)) return null;
  return matches.map((m) => osPlatforms(m.criteria)).reduce(eitherPlatform);
}

/** The limit each node of an `AND` configuration sets; all of them apply. */
export function configurationPlatforms(configuration: JsonObject): PlatformLimit[] {
  if (configuration.operator !== 'AND' || configuration.negate === true) return [];
  return asObjects(configuration.nodes).map(nodePlatforms);
}

/** The platform named by the vulnerable CPE's own target_sw field. */
export function targetSoftwarePlatforms(criteria: string): PlatformLimit {
  return TARGET_SOFTWARE.get(cpeFields(criteria)[10] ?? '') ?? null;
}
