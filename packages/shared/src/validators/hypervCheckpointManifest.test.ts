import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  HYPERV_BACKUP_KINDS,
  HYPERV_CHECKPOINT_SCHEMA_VERSION,
  hypervCheckpointGraphErrors,
  hypervCheckpointManifestSchema,
  isHypervBackupKind,
  type HypervCheckpointManifest,
} from './hypervCheckpointManifest';
import * as barrel from './index';

const FIXTURE_TEXT = readFileSync(
  new URL('./__fixtures__/hyperv-checkpoint-manifest.v1.json', import.meta.url),
  'utf8',
);

function fixture(): HypervCheckpointManifest {
  return JSON.parse(FIXTURE_TEXT) as HypervCheckpointManifest;
}

function recomputeSize(m: HypervCheckpointManifest): void {
  m.size = m.files.reduce((sum, f) => sum + f.size, 0);
}

function backupPathFor(m: HypervCheckpointManifest, sourcePath: string): string {
  return `snapshots/${m.id}/files/${sourcePath}`;
}

/** Re-point a disk node and its file at a new restorePath, so only the path rule can fail. */
function setDiskPath(m: HypervCheckpointManifest, nodeId: string, restorePath: string): void {
  const node = m.disks.find((d) => d.nodeId === nodeId)!;
  node.restorePath = restorePath;
  const file = m.files.find((f) => f.role === 'disk' && f.nodeId === nodeId)!;
  file.sourcePath = restorePath;
  file.backupPath = backupPathFor(m, restorePath);
}

function configFile(m: HypervCheckpointManifest, role: 'vmcx' | 'vmgs' | 'vmrs') {
  return m.files.find((f) => f.role === role)!;
}

const OTHER_GUID = '11111111-2222-4333-8444-555555555555';
const OTHER_HEX = 'f'.repeat(64);

describe('hyperv checkpoint manifest v1', () => {
  it('parses the golden fixture', () => {
    const parsed = hypervCheckpointManifestSchema.parse(JSON.parse(FIXTURE_TEXT));
    expect(parsed.backupKind).toBe('hyperv_checkpoint');
    expect(parsed.checkpointSchemaVersion).toBe(HYPERV_CHECKPOINT_SCHEMA_VERSION);
    expect(parsed.files).toHaveLength(7);
    expect(parsed.disks).toHaveLength(4);
    expect(parsed.attachments).toHaveLength(3);
    expect(hypervCheckpointGraphErrors(parsed, parsed.id)).toEqual([]);
  });

  it('describes the chain, the collision rename and the three configuration files', () => {
    const m = fixture();
    expect(m.id).toBe('hyperv-app01-1764867000-a1b2c3d4');
    expect(m.disks.map((d) => [d.nodeId, d.parentNodeId, d.restorePath])).toEqual([
      ['d0', null, 'Virtual Hard Disks/APP01.vhdx'],
      ['d1', 'd0', 'Virtual Hard Disks/APP01_6E1D2C3B-4A59-4F68-9C7B-8D0E1F2A3B4C.avhdx'],
      ['d2', null, 'Virtual Hard Disks/data.vhdx'],
      ['d3', null, 'Virtual Hard Disks/data~3.vhdx'],
    ]);
    expect(m.files.filter((f) => f.role !== 'disk').map((f) => f.role).sort()).toEqual(['vmcx', 'vmgs', 'vmrs']);
    for (const f of m.files) expect(f.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(m.timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  });

  type Case = { name: string; mutate: (m: HypervCheckpointManifest) => void; expectedId?: string; mentions: string };

  const CASES: Case[] = [
    {
      name: 'duplicate nodeId',
      mutate: (m) => { m.disks.push({ ...m.disks[2]! }); },
      mentions: 'd2',
    },
    {
      name: 'parentNodeId naming no node',
      mutate: (m) => { m.disks[1]!.parentNodeId = 'd9'; },
      mentions: 'd9',
    },
    {
      name: 'a two-node cycle',
      mutate: (m) => { m.disks[0]!.parentNodeId = 'd1'; },
      mentions: 'd0',
    },
    {
      name: 'attachment leafNodeId unknown',
      mutate: (m) => { m.attachments[2]!.leafNodeId = 'd9'; },
      mentions: 'd9',
    },
    {
      name: 'two attachments on one slot',
      mutate: (m) => { m.attachments[2]!.controllerLocation = 1; },
      mentions: 'SCSI 0:1',
    },
    {
      name: 'two attachments on one leaf',
      mutate: (m) => {
        m.attachments.push({ controllerType: 'SCSI', controllerNumber: 0, controllerLocation: 3, configDiskPath: 'x', leafNodeId: 'd2' });
      },
      mentions: 'd2',
    },
    {
      name: 'an attachment leaf that is another node\'s parent',
      mutate: (m) => {
        m.attachments.push({ controllerType: 'SCSI', controllerNumber: 0, controllerLocation: 3, configDiskPath: 'x', leafNodeId: 'd0' });
      },
      mentions: 'd0',
    },
    {
      name: 'a node no leaf reaches',
      mutate: (m) => { m.attachments.splice(2, 1); },
      mentions: 'd3',
    },
    {
      name: 'a disk node with no files[] entry',
      mutate: (m) => {
        m.files = m.files.filter((f) => f.nodeId !== 'd3');
        recomputeSize(m);
      },
      mentions: 'd3',
    },
    {
      name: 'checksum differs from blobSha256',
      mutate: (m) => { m.disks[2]!.blobSha256 = OTHER_HEX; },
      mentions: 'd2',
    },
    {
      name: 'two vmcx',
      mutate: (m) => {
        m.files.push({ ...configFile(m, 'vmcx') });
        recomputeSize(m);
      },
      mentions: 'vmcx',
    },
    {
      name: 'a vmrs with consistencyType crash',
      mutate: (m) => { m.consistencyType = 'crash'; },
      mentions: 'vmrs',
    },
    {
      name: 'a disk file sourcePath that differs from its node restorePath',
      mutate: (m) => {
        const f = m.files.find((x) => x.nodeId === 'd2')!;
        f.sourcePath = 'Virtual Hard Disks/datb.vhdx';
        f.backupPath = backupPathFor(m, f.sourcePath);
      },
      mentions: 'Virtual Hard Disks/datb.vhdx',
    },
    ...[
      'Virtual Hard Disks/../x.vhdx',
      'Virtual Hard Disks/./x.vhdx',
      'Virtual Hard Disks/a/x.vhdx',
      'Virtual Hard Disks\\x.vhdx',
      'C:/x.vhdx',
      'Virtual Hard Disks/x.vhdx:s',
      'Virtual Hard Disks/CON.vhdx',
      'Virtual Hard Disks/x.vhdx.',
      'Virtual Hard Disks/x.txt',
    ].map((restorePath): Case => ({
      name: `restorePath ${JSON.stringify(restorePath)}`,
      mutate: (m) => setDiskPath(m, 'd2', restorePath),
      mentions: restorePath,
    })),
    {
      name: 'a vmcx sourcePath with another GUID',
      mutate: (m) => {
        const f = configFile(m, 'vmcx');
        f.sourcePath = `Virtual Machines/${OTHER_GUID}.vmcx`;
        f.backupPath = backupPathFor(m, f.sourcePath);
      },
      mentions: OTHER_GUID,
    },
    {
      name: 'a vmcx sourcePath with another extension',
      mutate: (m) => {
        const f = configFile(m, 'vmcx');
        f.sourcePath = `Virtual Machines/${m.checkpointId}.xml`;
        f.backupPath = backupPathFor(m, f.sourcePath);
      },
      mentions: '.xml',
    },
    {
      name: 'two sourcePaths differing only by case',
      mutate: (m) => setDiskPath(m, 'd3', 'Virtual Hard Disks/DATA.vhdx'),
      mentions: 'Virtual Hard Disks/DATA.vhdx',
    },
    {
      name: 'backupPath not snapshots/<id>/files/<sourcePath>',
      mutate: (m) => { m.files[2]!.backupPath = 'snapshots/other/files/Virtual Hard Disks/data.vhdx'; },
      mentions: 'snapshots/other/files/Virtual Hard Disks/data.vhdx',
    },
    {
      name: 'size differs from the sum of files',
      mutate: (m) => { m.size += 1; },
      mentions: String(35437886977),
    },
    {
      name: 'id differs from the expected snapshot id',
      mutate: () => {},
      expectedId: 'hyperv-app01-1764867000-ffffffff',
      mentions: 'hyperv-app01-1764867000-ffffffff',
    },
  ];

  it.each(CASES)('reports each graph and path violation: $name', ({ mutate, expectedId, mentions }) => {
    const m = fixture();
    mutate(m);
    const errors = hypervCheckpointGraphErrors(m, expectedId ?? m.id);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(mentions);
  });

  it('checks nothing about the id when no expected id is given', () => {
    expect(hypervCheckpointGraphErrors(fixture())).toEqual([]);
  });

  it('rejects an unknown role', () => {
    const raw = JSON.parse(FIXTURE_TEXT);
    raw.files[4].role = 'vsv';
    expect(hypervCheckpointManifestSchema.safeParse(raw).success).toBe(false);
  });

  it('rejects a missing checksum', () => {
    const raw = JSON.parse(FIXTURE_TEXT);
    delete raw.files[0].checksum;
    expect(hypervCheckpointManifestSchema.safeParse(raw).success).toBe(false);
  });

  it('rejects an uppercase checksum', () => {
    const raw = JSON.parse(FIXTURE_TEXT);
    raw.files[0].checksum = raw.files[0].checksum.toUpperCase();
    expect(hypervCheckpointManifestSchema.safeParse(raw).success).toBe(false);
  });

  it('rejects an unknown key inside a files[] entry', () => {
    const raw = JSON.parse(FIXTURE_TEXT);
    raw.files[0].extra = true;
    expect(hypervCheckpointManifestSchema.safeParse(raw).success).toBe(false);
  });

  it('accepts an unknown top-level field', () => {
    const raw = JSON.parse(FIXTURE_TEXT);
    raw.futureField = { anything: 1 };
    const parsed = hypervCheckpointManifestSchema.parse(raw);
    expect((parsed as Record<string, unknown>).futureField).toEqual({ anything: 1 });
    expect(hypervCheckpointGraphErrors(parsed, parsed.id)).toEqual([]);
  });

  it('exports the kind helpers from the validators barrel', () => {
    expect(barrel.HYPERV_BACKUP_KINDS).toEqual(['hyperv_export', 'hyperv_checkpoint']);
    expect(barrel.isHypervBackupKind('hyperv_checkpoint')).toBe(true);
    expect(barrel.hypervCheckpointManifestSchema).toBe(hypervCheckpointManifestSchema);
    expect(HYPERV_BACKUP_KINDS).toEqual(['hyperv_export', 'hyperv_checkpoint']);
    expect(isHypervBackupKind('hyperv_export')).toBe(true);
    expect(isHypervBackupKind('file')).toBe(false);
    expect(isHypervBackupKind(undefined)).toBe(false);
  });
});
