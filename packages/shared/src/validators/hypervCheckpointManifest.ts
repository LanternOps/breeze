import { z } from 'zod';

/**
 * Hyper-V checkpoint backup manifest, version 1 (#13125).
 *
 * The contract is owned here. The Go agent (`agent/internal/backup/hyperv`,
 * W05b #13227) mirrors it and validates the same golden fixture
 * (`__fixtures__/hyperv-checkpoint-manifest.v1.json`). The single source for
 * the fields, path rules and graph invariants is the "Shared contract" section
 * of `docs/superpowers/plans/backup/2026-12-04-hyperv-checkpoint-backup-overview.md`;
 * change both sides together, and never change the fixture without the agent.
 */

export const HYPERV_BACKUP_KINDS = ['hyperv_export', 'hyperv_checkpoint'] as const;
export type HypervBackupKind = (typeof HYPERV_BACKUP_KINDS)[number];

export function isHypervBackupKind(v: unknown): v is HypervBackupKind {
  return typeof v === 'string' && (HYPERV_BACKUP_KINDS as readonly string[]).includes(v);
}

export const HYPERV_CHECKPOINT_SCHEMA_VERSION = 1;

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

const guid = z.string().regex(GUID);
const sha256 = z.string().regex(SHA256_HEX);
const nonNegInt = z.number().int().nonnegative();
const rfc3339 = z.iso.datetime({ offset: true });

export const hypervCheckpointDiskSchema = z
  .object({
    nodeId: z.string().min(1),
    parentNodeId: z.string().min(1).nullable(),
    blobSha256: sha256,
    diskFormat: z.enum(['VHDX', 'VHD']),
    diskType: z.enum(['Fixed', 'Dynamic', 'Differencing']),
    restorePath: z.string().min(1),
    virtualSize: nonNegInt,
  })
  .strict();

export const hypervCheckpointAttachmentSchema = z
  .object({
    controllerType: z.enum(['SCSI', 'IDE']),
    controllerNumber: nonNegInt,
    controllerLocation: nonNegInt,
    /** Informational only: never passed to a filesystem call or a script. */
    configDiskPath: z.string(),
    leafNodeId: z.string().min(1),
  })
  .strict();

export const HYPERV_CHECKPOINT_FILE_ROLES = ['disk', 'vmcx', 'vmgs', 'vmrs'] as const;
export type HypervCheckpointFileRole = (typeof HYPERV_CHECKPOINT_FILE_ROLES)[number];

export const hypervCheckpointFileSchema = z
  .object({
    role: z.enum(HYPERV_CHECKPOINT_FILE_ROLES),
    /** Present on role `disk` only. */
    nodeId: z.string().min(1).optional(),
    sourcePath: z.string().min(1),
    backupPath: z.string().min(1),
    size: nonNegInt,
    modTime: rfc3339,
    /** Lowercase SHA-256 of the bytes the upload sent. Mandatory in v1. */
    checksum: sha256,
  })
  .strict();

export const hypervCheckpointManifestSchema = z
  .object({
    id: z.string().min(1),
    backupKind: z.literal('hyperv_checkpoint'),
    checkpointSchemaVersion: z.literal(HYPERV_CHECKPOINT_SCHEMA_VERSION),
    vmId: guid,
    vmName: z.string().min(1),
    checkpointId: guid,
    checkpointName: z.string().min(1),
    checkpointType: z.enum(['ProductionOnly', 'Standard']),
    /** What was achieved, not what was asked for. */
    consistencyType: z.enum(['application', 'crash']),
    originalCheckpointType: z.string(),
    generation: z.number().int().min(1).max(2),
    configurationVersion: z.string(),
    vtpm: z.boolean(),
    timestamp: rfc3339,
    size: nonNegInt,
    disks: z.array(hypervCheckpointDiskSchema).min(1),
    attachments: z.array(hypervCheckpointAttachmentSchema).min(1),
    files: z.array(hypervCheckpointFileSchema).min(1),
  })
  // Forward compatibility: a newer agent may add top-level fields.
  .passthrough();

export type HypervCheckpointDisk = z.infer<typeof hypervCheckpointDiskSchema>;
export type HypervCheckpointAttachment = z.infer<typeof hypervCheckpointAttachmentSchema>;
export type HypervCheckpointFile = z.infer<typeof hypervCheckpointFileSchema>;
export type HypervCheckpointManifest = z.infer<typeof hypervCheckpointManifestSchema>;

// ---------------------------------------------------------------------------
// Path rules
// ---------------------------------------------------------------------------

const DISK_DIR = 'Virtual Hard Disks/';
const CONFIG_DIR = 'Virtual Machines/';
const DISK_EXTENSIONS = ['.vhdx', '.vhd', '.avhdx', '.avhd'];
const CONFIG_EXTENSIONS: Record<Exclude<HypervCheckpointFileRole, 'disk'>, string> = {
  vmcx: '.vmcx',
  vmgs: '.vmgs',
  vmrs: '.vmrs',
};
const MAX_CONFIG_COUNT: Record<Exclude<HypervCheckpointFileRole, 'disk'>, number> = {
  vmcx: 1,
  vmgs: 1,
  vmrs: 1,
};

/** Same list as the agent's `securefs.isWindowsDeviceName`. */
const DEVICE_NAMES = new Set(['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$']);
const DEVICE_SUFFIXES = new Set(['1', '2', '3', '4', '5', '6', '7', '8', '9', '¹', '²', '³']);

function isWindowsDeviceName(name: string): boolean {
  const dot = name.indexOf('.');
  const base = (dot >= 0 ? name.slice(0, dot) : name).replace(/ +$/, '').toUpperCase();
  if (DEVICE_NAMES.has(base)) return true;
  for (const prefix of ['COM', 'LPT']) {
    if (base.startsWith(prefix) && DEVICE_SUFFIXES.has(base.slice(prefix.length))) return true;
  }
  return false;
}

/**
 * The reason a disk file name is not one acceptable Windows name component,
 * or null when it is. Overview rule: 1 to 255 bytes; no `/`, `\`, `:` or
 * control character; not `.` or `..`; no trailing dot or space; not a device
 * name; a disk extension (case-insensitive).
 */
export function hypervDiskFileNameProblem(name: string): string | null {
  const bytes = new TextEncoder().encode(name).length;
  if (bytes < 1 || bytes > 255) return 'must be 1 to 255 bytes';
  if (name === '.' || name === '..') return 'must not be "." or ".."';
  // eslint-disable-next-line no-control-regex
  if (/[/\\:\u0000-\u001f\u007f]/.test(name)) return 'must not contain "/", "\\", ":" or a control character';
  if (/[. ]$/.test(name)) return 'must not end with a dot or a space';
  if (isWindowsDeviceName(name)) return 'must not be a Windows device name';
  const lower = name.toLowerCase();
  if (!DISK_EXTENSIONS.some((ext) => lower.endsWith(ext) && lower.length > ext.length)) {
    return `must have a disk extension (${DISK_EXTENSIONS.join(', ')})`;
  }
  return null;
}

function restorePathProblem(restorePath: string): string | null {
  if (!restorePath.startsWith(DISK_DIR)) return `must be "${DISK_DIR}<file name>"`;
  return hypervDiskFileNameProblem(restorePath.slice(DISK_DIR.length));
}

// ---------------------------------------------------------------------------
// Graph and path check
// ---------------------------------------------------------------------------

function slotLabel(a: HypervCheckpointAttachment): string {
  return `${a.controllerType} ${a.controllerNumber}:${a.controllerLocation}`;
}

/**
 * Every invariant and path rule of manifest v1, one message per violation;
 * `[]` when the manifest is valid. Run it on a schema-parsed manifest.
 *
 * Checks that depend on an earlier one are skipped when it failed, so a single
 * defect yields a single message: reachability and the leaf-parent rule need
 * every reference to resolve and no cycle; configuration-file paths are not
 * checked for a role that already appears too many times.
 */
export function hypervCheckpointGraphErrors(m: HypervCheckpointManifest, expectedId?: string): string[] {
  const errors: string[] = [];

  if (expectedId !== undefined && m.id !== expectedId) {
    errors.push(`id "${m.id}" is not the requested snapshot id "${expectedId}"`);
  }

  // --- References ---------------------------------------------------------
  const nodes = new Map<string, HypervCheckpointDisk>();
  let referencesResolve = true;
  m.disks.forEach((d, i) => {
    if (nodes.has(d.nodeId)) {
      errors.push(`disks[${i}]: duplicate nodeId "${d.nodeId}"`);
      referencesResolve = false;
      return;
    }
    nodes.set(d.nodeId, d);
  });
  m.disks.forEach((d, i) => {
    if (d.parentNodeId !== null && !nodes.has(d.parentNodeId)) {
      errors.push(`disks[${i}] "${d.nodeId}": parentNodeId "${d.parentNodeId}" names no node`);
      referencesResolve = false;
    }
  });
  m.attachments.forEach((a, i) => {
    if (!nodes.has(a.leafNodeId)) {
      errors.push(`attachments[${i}] (${slotLabel(a)}): leafNodeId "${a.leafNodeId}" names no node`);
      referencesResolve = false;
    }
  });

  // --- Attachment uniqueness ----------------------------------------------
  const slots = new Set<string>();
  const leaves = new Set<string>();
  m.attachments.forEach((a, i) => {
    const slot = slotLabel(a);
    if (slots.has(slot)) errors.push(`attachments[${i}]: slot ${slot} is attached more than once`);
    slots.add(slot);
    if (leaves.has(a.leafNodeId)) {
      errors.push(`attachments[${i}] (${slot}): leafNodeId "${a.leafNodeId}" is the leaf of another attachment`);
    }
    leaves.add(a.leafNodeId);
  });

  // --- Cycle, leaf-parent and reachability (need resolved references) -----
  if (referencesResolve) {
    let cyclic = false;
    const settled = new Set<string>();
    for (const start of nodes.keys()) {
      if (settled.has(start)) continue;
      const chain: string[] = [];
      const onChain = new Set<string>();
      let cur: string | null = start;
      while (cur !== null && !settled.has(cur)) {
        if (onChain.has(cur)) {
          const loop = [...chain.slice(chain.indexOf(cur)), cur];
          errors.push(`disks: parent chain ${loop.map((n) => `"${n}"`).join(' -> ')} forms a cycle`);
          cyclic = true;
          break;
        }
        onChain.add(cur);
        chain.push(cur);
        cur = nodes.get(cur)!.parentNodeId;
      }
      for (const n of chain) settled.add(n);
    }

    if (!cyclic) {
      const parents = new Set<string>();
      for (const d of m.disks) if (d.parentNodeId !== null) parents.add(d.parentNodeId);
      m.attachments.forEach((a, i) => {
        if (parents.has(a.leafNodeId)) {
          errors.push(`attachments[${i}] (${slotLabel(a)}): leaf "${a.leafNodeId}" is the parent of another node`);
        }
      });

      const reached = new Set<string>();
      for (const a of m.attachments) {
        let cur: string | null = a.leafNodeId;
        while (cur !== null && !reached.has(cur)) {
          reached.add(cur);
          cur = nodes.get(cur)!.parentNodeId;
        }
      }
      for (const id of nodes.keys()) {
        if (!reached.has(id)) errors.push(`disks: node "${id}" is not reached from any attachment leaf`);
      }
    }
  }

  // --- Disk paths -----------------------------------------------------------
  for (const d of nodes.values()) {
    const problem = restorePathProblem(d.restorePath);
    if (problem) errors.push(`disks "${d.nodeId}": restorePath "${d.restorePath}" ${problem}`);
  }

  // --- Files ------------------------------------------------------------------
  const diskFilesByNode = new Map<string, HypervCheckpointFile[]>();
  const configCounts: Record<string, number> = { vmcx: 0, vmgs: 0, vmrs: 0 };
  for (const f of m.files) {
    if (f.role === 'disk') {
      if (f.nodeId === undefined) {
        errors.push(`files "${f.sourcePath}": a disk file must name its nodeId`);
        continue;
      }
      const list = diskFilesByNode.get(f.nodeId) ?? [];
      list.push(f);
      diskFilesByNode.set(f.nodeId, list);
    } else {
      configCounts[f.role] = (configCounts[f.role] ?? 0) + 1;
      if (f.nodeId !== undefined) {
        errors.push(`files "${f.sourcePath}": a ${f.role} file must not carry a nodeId`);
      }
    }
  }

  for (const [nodeId, list] of diskFilesByNode) {
    if (!nodes.has(nodeId)) {
      errors.push(`files "${list[0]!.sourcePath}": nodeId "${nodeId}" names no node`);
    } else if (list.length > 1) {
      errors.push(`disks "${nodeId}": has ${list.length} disk files; exactly one is required`);
    }
  }
  for (const d of nodes.values()) {
    const list = diskFilesByNode.get(d.nodeId);
    if (!list) {
      errors.push(`disks "${d.nodeId}": has no files[] entry with role disk`);
      continue;
    }
    if (list.length !== 1) continue;
    const f = list[0]!;
    if (f.checksum !== d.blobSha256) {
      errors.push(`disks "${d.nodeId}": blobSha256 does not equal its file's checksum`);
    }
    if (f.sourcePath !== d.restorePath) {
      errors.push(`files "${f.sourcePath}": sourcePath does not equal node "${d.nodeId}" restorePath "${d.restorePath}"`);
    }
  }

  // Configuration files.
  if (configCounts.vmcx !== 1) {
    errors.push(`files: exactly one vmcx is required, found ${configCounts.vmcx}`);
  }
  for (const role of ['vmgs', 'vmrs'] as const) {
    if ((configCounts[role] ?? 0) > MAX_CONFIG_COUNT[role]) {
      errors.push(`files: at most one ${role} is allowed, found ${configCounts[role]}`);
    }
  }
  if (m.consistencyType === 'crash' && (configCounts.vmrs ?? 0) > 0) {
    errors.push('files: a crash-consistent checkpoint must not carry a vmrs file');
  }
  const overCount = (role: Exclude<HypervCheckpointFileRole, 'disk'>) =>
    (configCounts[role] ?? 0) > MAX_CONFIG_COUNT[role];

  for (const f of m.files) {
    if (f.role === 'disk' || overCount(f.role)) continue;
    const expected = `${CONFIG_DIR}${m.checkpointId}${CONFIG_EXTENSIONS[f.role]}`;
    if (f.sourcePath.toLowerCase() !== expected.toLowerCase()) {
      errors.push(`files "${f.sourcePath}": a ${f.role} sourcePath must be "${expected}" (any case)`);
    }
  }

  // Uniqueness and storage keys.
  const seen = new Map<string, string>();
  for (const f of m.files) {
    if (f.role !== 'disk' && overCount(f.role)) continue;
    const key = f.sourcePath.toLowerCase();
    const prior = seen.get(key);
    if (prior !== undefined) {
      errors.push(`files "${f.sourcePath}": sourcePath repeats "${prior}" (compared case-insensitively)`);
    } else {
      seen.set(key, f.sourcePath);
    }
  }
  const backupPrefix = `snapshots/${m.id}/files/`;
  for (const f of m.files) {
    if (f.backupPath !== `${backupPrefix}${f.sourcePath}`) {
      errors.push(`files "${f.sourcePath}": backupPath "${f.backupPath}" must be "${backupPrefix}${f.sourcePath}"`);
    }
  }

  const sum = m.files.reduce((total, f) => total + f.size, 0);
  if (m.size !== sum) errors.push(`size ${m.size} does not equal the sum of files[].size (${sum})`);

  return errors;
}
