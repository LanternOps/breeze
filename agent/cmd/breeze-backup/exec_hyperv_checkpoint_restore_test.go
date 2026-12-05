package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// W06 of #13125: restore of a hyperv_checkpoint snapshot.

const (
	cpRestoreVMID       = "9c5b1f7a-2d3e-4b6c-8a9f-0e1d2c3b4a59"
	cpRestoreCheckpoint = "3f2504e0-4f89-41d3-9a0c-0305e82c3301"
	// cpRestoreChild is the VM's own disk, a differencing child of the base
	// image APP01-base.vhdx (no checkpoint: the W06 lab's supported shape).
	cpRestoreChild = "APP01.vhdx"
	cpRestoreBase  = "APP01-base.vhdx"
)

// cpRestoreContent is the stored bytes of each file of the test manifest,
// keyed by sourcePath.
type cpRestoreContent map[string][]byte

// newCheckpointRestoreManifest returns a valid, restorable manifest v1
// shaped like the shared golden fixture but without a user checkpoint
// (APP01-base.vhdx <- APP01.vhdx on SCSI 0:0, data.vhdx on SCSI 0:1, a
// second data.vhdx stored as data~3.vhdx on SCSI 0:2, and the checkpoint's
// vmcx, vmgs and VMRS), with small real contents whose checksums and sizes
// match. The golden fixture's own chain ends in an .avhdx, which the restore
// refuses (TestExecHypervRestore_CheckpointRefusedBeforeAnyIO).
func newCheckpointRestoreManifest(id string) (*hyperv.CheckpointManifest, cpRestoreContent) {
	ts := time.Date(2026, 12, 4, 16, 50, 0, 0, time.UTC)
	parent := "d0"
	disks := []hyperv.CheckpointDisk{
		{NodeID: "d0", DiskFormat: "VHDX", DiskType: "Dynamic", RestorePath: "Virtual Hard Disks/" + cpRestoreBase, VirtualSize: 64 << 30},
		{NodeID: "d1", ParentNodeID: &parent, DiskFormat: "VHDX", DiskType: "Differencing", RestorePath: "Virtual Hard Disks/" + cpRestoreChild, VirtualSize: 64 << 30},
		{NodeID: "d2", DiskFormat: "VHDX", DiskType: "Dynamic", RestorePath: "Virtual Hard Disks/data.vhdx", VirtualSize: 32 << 30},
		{NodeID: "d3", DiskFormat: "VHDX", DiskType: "Fixed", RestorePath: "Virtual Hard Disks/data~3.vhdx", VirtualSize: 8 << 30},
	}
	content := cpRestoreContent{}
	m := &hyperv.CheckpointManifest{
		ID:                      id,
		BackupKind:              hyperv.BackupKindCheckpoint,
		CheckpointSchemaVersion: hyperv.CheckpointSchemaVersion,
		VMID:                    cpRestoreVMID,
		VMName:                  "APP01",
		CheckpointID:            cpRestoreCheckpoint,
		CheckpointName:          "breeze-backup-a1b2c3d4e5f6",
		CheckpointType:          "ProductionOnly",
		ConsistencyType:         "application",
		OriginalCheckpointType:  "Production",
		Generation:              2,
		ConfigurationVersion:    "10.0",
		Timestamp:               ts,
		Attachments: []hyperv.CheckpointAttachment{
			{ControllerType: "SCSI", ControllerNumber: 0, ControllerLocation: 0, ConfigDiskPath: `D:\Hyper-V\APP01\Virtual Hard Disks\` + cpRestoreChild, LeafNodeID: "d1"},
			{ControllerType: "SCSI", ControllerNumber: 0, ControllerLocation: 1, ConfigDiskPath: `D:\Hyper-V\APP01\Virtual Hard Disks\data.vhdx`, LeafNodeID: "d2"},
			{ControllerType: "SCSI", ControllerNumber: 0, ControllerLocation: 2, ConfigDiskPath: `E:\Data\APP01\data.vhdx`, LeafNodeID: "d3"},
		},
	}
	sum := func(b []byte) string {
		s := sha256.Sum256(b)
		return hex.EncodeToString(s[:])
	}
	for i := range disks {
		data := []byte("disk-bytes-" + disks[i].NodeID + strings.Repeat("x", 100*(i+1)))
		disks[i].BlobSHA256 = sum(data)
		content[disks[i].RestorePath] = data
		m.Files = append(m.Files, hyperv.CheckpointFile{Role: hyperv.RoleDisk, NodeID: disks[i].NodeID, SourcePath: disks[i].RestorePath,
			Size: int64(len(data)), ModTime: ts, Checksum: disks[i].BlobSHA256})
	}
	m.Disks = disks
	for _, c := range []struct{ role, ext string }{{hyperv.RoleVMCX, ".vmcx"}, {hyperv.RoleVMGS, ".vmgs"}, {hyperv.RoleVMRS, ".VMRS"}} {
		src := "Virtual Machines/" + strings.ToUpper(cpRestoreCheckpoint) + c.ext
		data := []byte("config-bytes-" + c.role)
		content[src] = data
		m.Files = append(m.Files, hyperv.CheckpointFile{Role: c.role, SourcePath: src, Size: int64(len(data)), ModTime: ts, Checksum: sum(data)})
	}
	for i := range m.Files {
		m.Files[i].BackupPath = "snapshots/" + id + "/files/" + m.Files[i].SourcePath
		m.Size += m.Files[i].Size
	}
	return m, content
}

// publishCheckpointRestoreSnapshot stores every file of m and then m itself
// (as anything JSON-encodable, so a test can publish a broken manifest) as
// the snapshot's manifest.json, and returns the published manifest object.
func publishCheckpointRestoreSnapshot(t *testing.T, provider providers.BackupProvider, id string, m any, content cpRestoreContent, files []hyperv.CheckpointFile) backup.PublishedObject {
	t.Helper()
	dir := t.TempDir()
	for i, f := range files {
		data, ok := content[f.SourcePath]
		if !ok || f.BackupPath == "" {
			continue
		}
		local := filepath.Join(dir, "f"+strings.Repeat("_", i))
		if err := os.WriteFile(local, data, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := provider.Upload(local, f.BackupPath); err != nil {
			t.Fatalf("upload %s: %v", f.BackupPath, err)
		}
	}
	obj, err := publishHypervManifestJSON(context.Background(), provider, "", id, m)
	if err != nil {
		t.Fatalf("publish manifest: %v", err)
	}
	return obj
}

// downloadRecorder is a local store that records every download of a
// snapshot file (anything but a manifest).
type downloadRecorder struct {
	*providers.LocalProvider
	mu   sync.Mutex
	keys []string
}

func (p *downloadRecorder) record(key string) {
	if strings.HasSuffix(key, "/manifest.json") {
		return
	}
	p.mu.Lock()
	p.keys = append(p.keys, key)
	p.mu.Unlock()
}

func (p *downloadRecorder) Download(remote, local string) error {
	p.record(remote)
	return p.LocalProvider.Download(remote, local)
}

func (p *downloadRecorder) DownloadContext(ctx context.Context, remote, local string) error {
	p.record(remote)
	return p.LocalProvider.DownloadContext(ctx, remote, local)
}

func (p *downloadRecorder) downloads() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.keys...)
}

// cpRestoreHarness is a backup manager over a recording local store with a
// configured staging base, and every Hyper-V seam stubbed.
type cpRestoreHarness struct {
	mgr         *backup.BackupManager
	store       *downloadRecorder
	storeDir    string
	stagingBase string
	destRoot    string
	rec         *hypervSeamRecorder
}

func newCPRestoreHarness(t *testing.T) *cpRestoreHarness {
	t.Helper()
	h := &cpRestoreHarness{storeDir: t.TempDir(), stagingBase: t.TempDir(), destRoot: t.TempDir()}
	h.store = &downloadRecorder{LocalProvider: privateTestLocalProvider(t, h.storeDir)}
	h.mgr = backup.NewBackupManager(backup.BackupConfig{Provider: h.store, StagingDir: h.stagingBase, AgentID: "agent-1"})
	h.rec = stubHypervSeams(t, nil, constFree(1<<50), func() (string, error) { return h.destRoot, nil }, nil)
	return h
}

func cpRestorePayload(t *testing.T, fields map[string]any) json.RawMessage {
	t.Helper()
	payload, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	return payload
}

func assertCPDirEmpty(t *testing.T, what, dir string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read %s %s: %v", what, dir, err)
	}
	if len(entries) != 0 {
		var names []string
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("%s %s is not empty: %v", what, dir, names)
	}
}

func TestHypervManifestKind(t *testing.T) {
	cp, _ := newCheckpointRestoreManifest("hv-kind")
	cpJSON, err := json.Marshal(cp)
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := os.ReadFile("../../../packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json")
	if err != nil {
		t.Fatalf("read shared fixture: %v", err)
	}
	newer := "this snapshot was written by a newer Breeze agent"
	cases := []struct {
		name    string
		data    string
		want    string
		wantErr string
	}{
		{name: "export manifest (no backupKind)", data: `{"id":"x","vmName":"v","exportRoot":"v","files":[]}`, want: "hyperv_export"},
		{name: "explicit export kind", data: `{"id":"x","backupKind":"hyperv_export"}`, want: "hyperv_export"},
		{name: "checkpoint manifest", data: string(cpJSON), want: "hyperv_checkpoint"},
		{name: "shared golden fixture", data: string(fixture), want: "hyperv_checkpoint"},
		{name: "unknown kind", data: `{"id":"x","backupKind":"hyperv_future"}`, wantErr: newer + ` (backupKind "hyperv_future", schema 0); update the agent on this device`},
		{name: "newer checkpoint schema", data: `{"id":"x","backupKind":"hyperv_checkpoint","checkpointSchemaVersion":2}`, wantErr: newer + ` (backupKind "hyperv_checkpoint", schema 2); update the agent on this device`},
		{name: "not JSON", data: `not json`, wantErr: "the snapshot manifest is not valid JSON"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := hypervManifestKind([]byte(tc.data))
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("want error containing %q, got kind=%q err=%v", tc.wantErr, got, err)
				}
				return
			}
			if err != nil || got != tc.want {
				t.Fatalf("got kind=%q err=%v, want %q", got, err, tc.want)
			}
		})
	}
}

func TestExecHypervRestore_KindMismatchRefused(t *testing.T) {
	t.Run("export snapshot, checkpoint asked", func(t *testing.T) {
		h := newCPRestoreHarness(t)
		uploadHypervTestSnapshot(t, h.store, "hv-export-1", 1*gib)
		res := execHypervRestore(context.Background(),
			cpRestorePayload(t, map[string]any{"snapshotId": "hv-export-1", "backupKind": "hyperv_checkpoint"}), h.mgr)
		want := "Hyper-V restore: the snapshot is a hyperv_export backup but the restore asked for hyperv_checkpoint; nothing was restored"
		if res.Success || res.Stderr != want {
			t.Fatalf("got success=%t stderr=%q, want %q", res.Success, res.Stderr, want)
		}
		if d := h.store.downloads(); len(d) != 0 || h.rec.importCalls != 0 {
			t.Fatalf("downloads %v, imports %d: want none", d, h.rec.importCalls)
		}
		assertCPDirEmpty(t, "staging base", h.stagingBase)
	})
	t.Run("checkpoint snapshot, export asked", func(t *testing.T) {
		h := newCPRestoreHarness(t)
		m, content := newCheckpointRestoreManifest("hv-cp-1")
		publishCheckpointRestoreSnapshot(t, h.store, m.ID, m, content, m.Files)
		res := execHypervRestore(context.Background(),
			cpRestorePayload(t, map[string]any{"snapshotId": m.ID, "backupKind": "hyperv_export"}), h.mgr)
		want := "Hyper-V restore: the snapshot is a hyperv_checkpoint backup but the restore asked for hyperv_export; nothing was restored"
		if res.Success || res.Stderr != want {
			t.Fatalf("got success=%t stderr=%q, want %q", res.Success, res.Stderr, want)
		}
		if d := h.store.downloads(); len(d) != 0 || h.rec.importCalls != 0 {
			t.Fatalf("downloads %v, imports %d: want none", d, h.rec.importCalls)
		}
		assertCPDirEmpty(t, "staging base", h.stagingBase)
		assertCPDirEmpty(t, "destination root", h.destRoot)
	})
}

func TestExecHypervRestore_ExportManifestKeepsTodaysPath(t *testing.T) {
	for _, kind := range []string{"", "hyperv_export"} {
		t.Run("backupKind="+kind, func(t *testing.T) {
			h := newCPRestoreHarness(t)
			uploadHypervTestSnapshot(t, h.store, "hv-export-2", 1*gib)
			fields := map[string]any{"snapshotId": "hv-export-2", "vmName": "Recovered VM"}
			if kind != "" {
				fields["backupKind"] = kind
			}
			res := execHypervRestore(context.Background(), cpRestorePayload(t, fields), h.mgr)
			if !res.Success {
				t.Fatalf("restore failed: %s", res.Stderr)
			}
			if h.rec.importCalls != 1 {
				t.Fatalf("Import-VM seam called %d times, want 1", h.rec.importCalls)
			}
			if d := h.store.downloads(); len(d) != 1 || !strings.HasSuffix(d[0], "/disk.vhdx") {
				t.Fatalf("downloads %v, want the one export file", d)
			}
			assertNoHypervStagingLeft(t, h.stagingBase)
		})
	}
}

func TestExecHypervRestore_CheckpointManifestValidatedBeforeAnyIO(t *testing.T) {
	const id = "hv-cp-validate"
	cases := []struct {
		name    string
		payload string // snapshot id asked for; defaults to id
		mutate  func(m *hyperv.CheckpointManifest)
		want    string // substring of the validation error
	}{
		{name: "traversal in a disk restorePath", mutate: func(m *hyperv.CheckpointManifest) {
			m.Disks[0].RestorePath = "Virtual Hard Disks/../" + cpRestoreBase
			m.Files[0].SourcePath = m.Disks[0].RestorePath
			m.Files[0].BackupPath = "snapshots/" + id + "/files/" + m.Files[0].SourcePath
		}, want: "restorePath"},
		{name: "dot-dot file name", mutate: func(m *hyperv.CheckpointManifest) {
			m.Disks[2].RestorePath = "Virtual Hard Disks/.."
			m.Files[2].SourcePath = m.Disks[2].RestorePath
			m.Files[2].BackupPath = "snapshots/" + id + "/files/" + m.Files[2].SourcePath
		}, want: "traversal"},
		{name: "backslash separator in a name", mutate: func(m *hyperv.CheckpointManifest) {
			m.Disks[2].RestorePath = `Virtual Hard Disks/..\..\Windows\evil.vhdx`
			m.Files[2].SourcePath = m.Disks[2].RestorePath
			m.Files[2].BackupPath = "snapshots/" + id + "/files/" + m.Files[2].SourcePath
		}, want: "separator"},
		{name: "device-name alias", mutate: func(m *hyperv.CheckpointManifest) {
			m.Disks[2].RestorePath = "Virtual Hard Disks/CON.vhdx"
			m.Files[2].SourcePath = m.Disks[2].RestorePath
			m.Files[2].BackupPath = "snapshots/" + id + "/files/" + m.Files[2].SourcePath
		}, want: "CON"},
		{name: "disk sourcePath differs from its restorePath", mutate: func(m *hyperv.CheckpointManifest) {
			m.Files[2].SourcePath = "Virtual Hard Disks/other.vhdx"
			m.Files[2].BackupPath = "snapshots/" + id + "/files/" + m.Files[2].SourcePath
		}, want: "sourcePath"},
		{name: "config file outside Virtual Machines", mutate: func(m *hyperv.CheckpointManifest) {
			m.Files[4].SourcePath = "../" + strings.ToUpper(cpRestoreCheckpoint) + ".vmcx"
			m.Files[4].BackupPath = "snapshots/" + id + "/files/" + m.Files[4].SourcePath
		}, want: "sourcePath"},
		{name: "backupPath of another snapshot", mutate: func(m *hyperv.CheckpointManifest) {
			m.Files[1].BackupPath = "snapshots/other-snapshot/files/" + m.Files[1].SourcePath
		}, want: "backupPath"},
		{name: "manifest id is another snapshot's", mutate: func(m *hyperv.CheckpointManifest) {
			m.ID = "other-snapshot"
		}, want: "id"},
		{name: "checksum missing", mutate: func(m *hyperv.CheckpointManifest) {
			m.Files[5].Checksum = ""
		}, want: "checksum"},
		{name: "cycle in the disk graph", mutate: func(m *hyperv.CheckpointManifest) {
			p := "d1"
			m.Disks[0].ParentNodeID = &p
		}, want: "cycle"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newCPRestoreHarness(t)
			m, content := newCheckpointRestoreManifest(id)
			tc.mutate(m)
			publishCheckpointRestoreSnapshot(t, h.store, id, m, content, m.Files)
			res := execHypervRestore(context.Background(),
				cpRestorePayload(t, map[string]any{"snapshotId": id, "backupKind": "hyperv_checkpoint"}), h.mgr)
			prefix := "Hyper-V restore: the snapshot manifest is not valid: "
			if res.Success || !strings.HasPrefix(res.Stderr, prefix) || !strings.HasSuffix(res.Stderr, "; nothing was restored") {
				t.Fatalf("want the validation refusal, got success=%t stderr=%q", res.Success, res.Stderr)
			}
			if !strings.Contains(res.Stderr, tc.want) {
				t.Fatalf("refusal %q does not name %q", res.Stderr, tc.want)
			}
			if d := h.store.downloads(); len(d) != 0 {
				t.Fatalf("downloads before validation: %v", d)
			}
			if h.rec.importCalls != 0 {
				t.Fatalf("Import-VM seam called %d times", h.rec.importCalls)
			}
			assertCPDirEmpty(t, "staging base", h.stagingBase)
			assertCPDirEmpty(t, "destination root", h.destRoot)
		})
	}
}

// A snapshot the restore cannot rebuild is refused from its manifest alone,
// before any download, folder or script (W06 lab, Step 0): a crash-consistent
// checkpoint (Compare-VM refuses its configuration without the .VMRS), and a
// snapshot of a VM that had its own checkpoints (its configuration names a
// parent checkpoint).
func TestExecHypervRestore_CheckpointRefusedBeforeAnyIO(t *testing.T) {
	const id = "hv-cp-refuse"
	cases := []struct {
		name   string
		mutate func(m *hyperv.CheckpointManifest)
		want   string
	}{
		{name: "crash-consistent", mutate: func(m *hyperv.CheckpointManifest) {
			m.CheckpointType = "Standard"
			m.ConsistencyType = "crash"
			var kept []hyperv.CheckpointFile
			m.Size = 0
			for _, f := range m.Files {
				if f.Role == hyperv.RoleVMRS {
					continue
				}
				kept = append(kept, f)
				m.Size += f.Size
			}
			m.Files = kept
		}, want: "Hyper-V restore: snapshot " + id + " is crash-consistent (a Standard checkpoint taken without the VM's memory), and this agent cannot restore crash-consistent checkpoint snapshots; nothing was restored. Restore an application-consistent or export-method backup of this VM."},
		{name: "leaf is a checkpoint disk", mutate: func(m *hyperv.CheckpointManifest) {
			renameCPRestoreDisk(m, 1, "APP01_6E1D2C3B-4A59-4F68-9C7B-8D0E1F2A3B4C.avhdx")
		}, want: `Hyper-V restore: snapshot ` + id + ` was taken of a VM that had its own checkpoints (disk file "APP01_6E1D2C3B-4A59-4F68-9C7B-8D0E1F2A3B4C.avhdx"), and this agent cannot restore such snapshots; nothing was restored. Restore an export-method backup of this VM.`},
		{name: "ancestor is a checkpoint disk", mutate: func(m *hyperv.CheckpointManifest) {
			renameCPRestoreDisk(m, 0, "APP01_OLD.AVHD")
		}, want: `Hyper-V restore: snapshot ` + id + ` was taken of a VM that had its own checkpoints (disk file "APP01_OLD.AVHD"), and this agent cannot restore such snapshots; nothing was restored. Restore an export-method backup of this VM.`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newCPRestoreHarness(t)
			m, content := newCheckpointRestoreManifest(id)
			tc.mutate(m)
			if err := m.Validate(id); err != nil {
				t.Fatalf("test manifest must be valid, so only the restorability rule refuses it: %v", err)
			}
			publishCheckpointRestoreSnapshot(t, h.store, id, m, content, m.Files)
			res := execHypervRestore(context.Background(),
				cpRestorePayload(t, map[string]any{"snapshotId": id, "backupKind": "hyperv_checkpoint"}), h.mgr)
			if res.Success || res.Stderr != tc.want {
				t.Fatalf("got success=%t\n got %q\nwant %q", res.Success, res.Stderr, tc.want)
			}
			if d := h.store.downloads(); len(d) != 0 {
				t.Fatalf("downloads before the refusal: %v", d)
			}
			if h.rec.importCalls != 0 {
				t.Fatalf("Import-VM seam called %d times", h.rec.importCalls)
			}
			assertCPDirEmpty(t, "staging base", h.stagingBase)
			assertCPDirEmpty(t, "destination root", h.destRoot)
		})
	}
}

// renameCPRestoreDisk renames disk node i (and its file) to name, keeping
// the manifest valid.
func renameCPRestoreDisk(m *hyperv.CheckpointManifest, i int, name string) {
	m.Disks[i].RestorePath = "Virtual Hard Disks/" + name
	for j := range m.Files {
		if m.Files[j].NodeID == m.Disks[i].NodeID {
			m.Files[j].SourcePath = m.Disks[i].RestorePath
			m.Files[j].BackupPath = "snapshots/" + m.ID + "/files/" + m.Files[j].SourcePath
		}
	}
}

// useCPRestoreStateDir points the checkpoint state folder (journal and locks)
// at a folder that does not exist yet inside t.TempDir(), so backup.TrustedStateDir
// creates it private, and puts the seam back afterwards.
func useCPRestoreStateDir(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "state")
	prev := hypervCheckpointStateDir
	hypervCheckpointStateDir = func() string { return dir }
	t.Cleanup(func() { hypervCheckpointStateDir = prev })
	return dir
}

// cpSeams stubs the four checkpoint restore seams and records their calls in
// order. A seam a test does not configure fails loudly rather than reaching
// PowerShell.
type cpSeams struct {
	mu       sync.Mutex
	calls    []string
	importFn func(ctx context.Context, p hyperv.CheckpointImportParams) (string, error)
	finishFn func(ctx context.Context, vmID string, p hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error)
	removeFn func(ctx context.Context, vmID, dest string) (bool, bool, error)
	findFn   func(ctx context.Context, dest string) ([]string, error)
}

func (s *cpSeams) record(name string) {
	s.mu.Lock()
	s.calls = append(s.calls, name)
	s.mu.Unlock()
}

func (s *cpSeams) callList() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.calls...)
}

func (s *cpSeams) count(name string) int {
	n := 0
	for _, c := range s.callList() {
		if c == name {
			n++
		}
	}
	return n
}

func stubCheckpointSeams(t *testing.T) *cpSeams {
	t.Helper()
	s := &cpSeams{}
	prevImport, prevFinish, prevRemove, prevFind := importCheckpointTree, finishCheckpointImport, removeImportedVM, findVMsUnder
	t.Cleanup(func() {
		importCheckpointTree, finishCheckpointImport, removeImportedVM, findVMsUnder = prevImport, prevFinish, prevRemove, prevFind
	})
	importCheckpointTree = func(ctx context.Context, p hyperv.CheckpointImportParams) (string, error) {
		s.record("import")
		if s.importFn == nil {
			return "", errors.New("import seam not configured")
		}
		return s.importFn(ctx, p)
	}
	finishCheckpointImport = func(ctx context.Context, vmID string, p hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error) {
		s.record("finish")
		if s.finishFn == nil {
			return nil, errors.New("finish seam not configured")
		}
		return s.finishFn(ctx, vmID, p)
	}
	removeImportedVM = func(ctx context.Context, vmID, dest string) (bool, bool, error) {
		s.record("remove")
		if s.removeFn == nil {
			return false, false, errors.New("remove seam not configured")
		}
		return s.removeFn(ctx, vmID, dest)
	}
	findVMsUnder = func(ctx context.Context, dest string) ([]string, error) {
		s.record("find")
		if s.findFn == nil {
			return nil, errors.New("find seam not configured")
		}
		return s.findFn(ctx, dest)
	}
	return s
}
