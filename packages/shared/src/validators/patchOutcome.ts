import { z } from 'zod';
import { PATCH_OUTCOMES, PATCH_PROVIDERS, PATCH_RESTORE_RESULTS } from '../types/patchOutcome';

/**
 * Third-party patch outcome wire contracts (#14129, plan contract C2). Every package id, version
 * and winget code the agent reports is checked against a fixed pattern (the outcome tables' CHECK
 * constraints use the same patterns), so no free text from a device reaches those columns. Entries
 * are not strict: an `install_patches` entry keeps every key it carries today (status, message,
 * skipReason …) and these schemas validate only the outcome fields.
 */

/**
 * A winget package id: starts alphanumeric, then letters, digits, `.`, `_`, `+`, `-`; at most 128.
 * The outcome tables' CHECK constraints use the same pattern (pinned by a schema test in the API).
 */
export const PROVIDER_PACKAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
export const providerPackageIdSchema = z.string().regex(PROVIDER_PACKAGE_ID_PATTERN, 'invalid package id');

/** A package version: starts alphanumeric, then letters, digits, `.`, `_`, `+`, `-`; at most 64. */
export const PROVIDER_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
export const providerVersionSchema = z.string().regex(PROVIDER_VERSION_PATTERN, 'invalid version');

/**
 * A version as the agent reports it: `""` means it read none (or, for `actedVersion`, pinned none).
 * The tables store `""` as NULL; their CHECKs refuse an empty string.
 */
const reportedVersionSchema = z.union([z.literal(''), providerVersionSchema]);

/** winget's HRESULT, formatted by the agent as `0x%08X`. */
const wingetCodeSchema = z.string().regex(/^0x[0-9A-F]{8}$/, 'winget code must be 0x plus 8 upper-case hex digits');

/**
 * An installer exit code. Windows exit codes are 32-bit; an agent may report them signed or
 * unsigned (`0xC0000005` as -1073741819 or 3221225477), so both are accepted and the output is
 * always the signed form, which fits the `integer` column. Anything wider is refused.
 */
const installerExitCodeSchema = z
  .number()
  .int()
  .min(-2147483648)
  .max(4294967295)
  .transform((code) => code | 0);

/** A status or skip reason token, e.g. `installed`, `version_held`. */
const tokenSchema = z.string().regex(/^[a-z][a-z_]{0,31}$/, 'invalid token');

const providerSchema = z.enum(PATCH_PROVIDERS);

/** The agent's one restore attempt after a `missing` install: either none, or one with a result. */
const restoreSchema = z.discriminatedUnion('attempted', [
  z.object({ attempted: z.literal(false) }).strict(),
  z.object({
    attempted: z.literal(true),
    version: reportedVersionSchema.optional(),
    result: z.enum(PATCH_RESTORE_RESULTS),
    wingetCode: wingetCodeSchema.optional(),
    installerExitCode: installerExitCodeSchema.optional(),
  }),
]);

const installOutcomeFields = {
  provider: providerSchema,
  outcome: z.enum(PATCH_OUTCOMES),
  /** Installed version in the before-read; `""` if unread. */
  fromVersion: reportedVersionSchema.optional(),
  /** Echoed from the payload. */
  expectedVersion: reportedVersionSchema.optional(),
  /** The version pinned; `""` when nothing was pinned or run. */
  actedVersion: reportedVersionSchema.optional(),
  /** Installed version in the after-read. */
  toVersion: reportedVersionSchema.optional(),
  /** Last install or upgrade invocation; omitted if none ran. */
  wingetCode: wingetCodeSchema.optional(),
  installerExitCode: installerExitCodeSchema.optional(),
  timedOut: z.boolean().optional(),
  /** Only on the synthetic result after an agent restart (plan P5). */
  interrupted: z.boolean().optional(),
  rebootRequired: z.boolean().optional(),
  restore: restoreSchema.optional(),
};

/** The outcome fields of one per-patch entry of an `install_patches` result. */
export const installOutcomeEntrySchema = z.object({
  /** The agent's patch reference (`patches.id`). */
  id: z.string().uuid().optional(),
  externalId: z.string().max(256).optional(),
  ...installOutcomeFields,
});
export type InstallOutcomeEntry = z.infer<typeof installOutcomeEntrySchema>;

/** One package of a `verify_packages` result. */
export const verifyResultEntrySchema = z.object({
  provider: providerSchema,
  packageId: providerPackageIdSchema,
  state: z.enum(['present', 'absent', 'unknown']),
  installedVersion: reportedVersionSchema.optional(),
  availableVersion: reportedVersionSchema.optional(),
  /** An install interrupted by an agent restart, settled inside this command (plan P5). */
  settled: z.object({ commandId: z.string().uuid(), ...installOutcomeFields }).optional(),
});
export type VerifyResultEntry = z.infer<typeof verifyResultEntrySchema>;

/** The result entry of a `repair_package` command. */
export const repairResultEntrySchema = z.object({
  provider: providerSchema,
  packageId: providerPackageIdSchema,
  status: tokenSchema,
  outcome: z.enum(['updated', 'missing', 'unverified']),
  actedVersion: reportedVersionSchema.optional(),
  toVersion: reportedVersionSchema.optional(),
  wingetCode: wingetCodeSchema.optional(),
  installerExitCode: installerExitCodeSchema.optional(),
  timedOut: z.boolean().optional(),
  skipReason: tokenSchema.optional(),
});
export type RepairResultEntry = z.infer<typeof repairResultEntrySchema>;
