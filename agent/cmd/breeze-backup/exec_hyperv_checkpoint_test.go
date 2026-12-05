package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/volinfo"
)

// The checkpoint backup command, end to end through execHypervBackup, with
// every Hyper-V seam stubbed: the source "disks" and configuration files are
// temp files, the store is a local provider in a temp dir, and the run
// carries a real job id and agent id so the snapshot is attested.

const (
	cpVMID  = jVMA
	cpID1   = jCPA                                   // the ProductionOnly checkpoint
	cpID2   = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f" // the Standard checkpoint
	cpGuest = "Windows Server 2022 Datacenter"
	// cpRefusal is a create error from a refused production checkpoint.
	cpRefusal = "Checkpoint-VM : Could not create a production checkpoint for 'Accounting VM'."
	cpCause   = "Checkpoint-VM : Could not create a production checkpoint for 'Accounting VM'"
	winFix    = "Check that the Hyper-V Volume Shadow Copy Requestor integration service is enabled for the VM and running in the guest."
	linuxFix  = "Install and start hv_vss_daemon in the guest (on Ubuntu, the linux-cloud-tools package for the running kernel)."
)

// cpHarness is one checkpoint backup's fake host, store and seams.
type cpHarness struct {
	t        *testing.T
	host     *checkpointHost
	export   *hypervSeamRecorder
	estimate *atomic.Int64
	vmDir    string
	vhdDir   string
	storeDir string
	local    *providers.LocalProvider
	provider providers.BackupProvider
	retrier  *checkpointCleanupRetrier
	probe    hyperv.CheckpointProbe
	capture  hyperv.CapturedCheckpoint
	live     []string
	low      atomic.Bool

	// createFn overrides the default create (n counts creates from 1).
	createFn  func(r hyperv.CheckpointRequest, n int) (hyperv.CreatedCheckpoint, error)
	captureFn func() (hyperv.CapturedCheckpoint, error)

	mu            sync.Mutex
	creates       []hyperv.CheckpointRequest
	probes        int
	captures      int
	deleteCtxErrs []error
}

func newCPHarness(t *testing.T) *cpHarness {
	t.Helper()
	h := &cpHarness{t: t, host: &checkpointHost{}, estimate: &atomic.Int64{}}
	// Export seams first: a checkpoint run must never reach them.
	h.export = stubHypervSeams(t,
		func(string) (int64, error) { h.estimate.Add(1); return 0, errors.New("export estimate must not run") },
		constFree(0), nil, nil)
	installCheckpointHost(t, h.host)

	prevCreate, prevCapture, prevProbe, prevDelete := createBackupCheckpoint, captureCheckpoint, probeCheckpointVM, deleteBackupCheckpoint
	prevRetrier, prevInterval, prevRestorable := checkpointCleanupRetries, hypervStagingGuardInterval, checkpointCrashConsistentRestorable
	prevSpace, prevSystem := hypervVolumeSpace, hypervIsSystemVolume
	t.Cleanup(func() {
		createBackupCheckpoint, captureCheckpoint, probeCheckpointVM, deleteBackupCheckpoint = prevCreate, prevCapture, prevProbe, prevDelete
		checkpointCleanupRetries, hypervStagingGuardInterval, checkpointCrashConsistentRestorable = prevRetrier, prevInterval, prevRestorable
		hypervVolumeSpace, hypervIsSystemVolume = prevSpace, prevSystem
	})
	hypervStagingGuardInterval = 2 * time.Millisecond
	hypervIsSystemVolume = func(string) bool { return false }
	hypervVolumeSpace = func(string) (volinfo.Info, error) {
		if h.low.Load() {
			return volinfo.Info{Root: "/D", Free: 3 * gib, Total: 200 * gib}, nil
		}
		return volinfo.Info{Root: "/D", Free: 1000 * gib, Total: 2000 * gib}, nil
	}

	h.vmDir = t.TempDir()
	h.vhdDir = filepath.Join(h.vmDir, "Virtual Hard Disks")
	snapDir := filepath.Join(h.vmDir, "Snapshots")
	for _, d := range []string{h.vhdDir, snapDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	base, userA, userB, data := h.disk("APP01.vhdx"), h.disk("APP01_A.vhdx"), h.disk("APP01_B.vhdx"), h.disk("data.vhdx")
	h.live = []string{h.disk("APP01_LIVE.avhdx"), h.disk("data_LIVE.avhdx")}
	cfg := filepath.Join(snapDir, strings.ToUpper(cpID1))
	for _, ext := range []string{".vmcx", ".vmgs", ".VMRS"} {
		h.write(cfg+ext, "config "+ext)
	}

	h.probe = hyperv.CheckpointProbe{
		VMID: strings.ToUpper(cpVMID), Name: checkpointTestVM, State: "Running", CheckpointType: "Production",
		ReplicationMode: "None", ConfigurationVersion: "9.0",
		ConfigurationFile:    filepath.Join(h.vmDir, "Virtual Machines", strings.ToUpper(cpVMID)+".vmcx"),
		GuestOS:              cpGuest,
		SnapshotFileLocation: h.vmDir, Generation: 2, VTPM: true, MemoryAssigned: 4 * gib,
		Disks: []hyperv.ProbeDisk{
			{Path: userB, Chain: []hyperv.ProbeVHD{{Path: userB, FileSize: 10, VirtualSize: 40 * gib}, {Path: userA, FileSize: 10, VirtualSize: 40 * gib}, {Path: base, FileSize: 10, VirtualSize: 40 * gib}}},
			{Path: data, Chain: []hyperv.ProbeVHD{{Path: data, FileSize: 10, VirtualSize: 10 * gib}}},
		},
		WriteBytesPerSec: map[string]float64{userB: 1000, data: 1000},
	}
	h.capture = hyperv.CapturedCheckpoint{
		Attachments: []hyperv.CapturedAttachment{
			{ControllerType: "SCSI", ControllerNumber: 0, ControllerLocation: 0, Path: userB},
			{ControllerType: "SCSI", ControllerNumber: 0, ControllerLocation: 1, Path: data},
		},
		Chains: map[string][]hyperv.CapturedVHD{
			userB: {
				{Path: userB, VHDFormat: "VHDX", VHDType: "Differencing", FileSize: 10, Size: 40 * gib},
				{Path: userA, VHDFormat: "VHDX", VHDType: "Differencing", FileSize: 10, Size: 40 * gib},
				{Path: base, VHDFormat: "VHDX", VHDType: "Dynamic", FileSize: 10, Size: 40 * gib},
			},
			data: {{Path: data, VHDFormat: "VHDX", VHDType: "Fixed", FileSize: 10, Size: 10 * gib}},
		},
		ConfigFiles:          []string{cfg + ".vmcx", cfg + ".vmgs", cfg + ".VMRS"},
		Generation:           2,
		ConfigurationVersion: "9.0",
		VTPM:                 true,
	}

	h.storeDir = t.TempDir()
	h.local = privateTestLocalProvider(t, h.storeDir)
	h.provider = h.local

	probeCheckpointVM = func(_ context.Context, name string) (hyperv.CheckpointProbe, error) {
		h.mu.Lock()
		h.probes++
		h.mu.Unlock()
		if name != checkpointTestVM {
			return hyperv.CheckpointProbe{}, errors.New("stub: no such VM " + name)
		}
		return h.probe, nil
	}
	createBackupCheckpoint = func(_ context.Context, r hyperv.CheckpointRequest) (hyperv.CreatedCheckpoint, error) {
		h.mu.Lock()
		h.creates = append(h.creates, r)
		n := len(h.creates)
		h.mu.Unlock()
		if h.createFn != nil {
			return h.createFn(r, n)
		}
		return h.defaultCreate(r, n)
	}
	captureCheckpoint = func(_ context.Context, vmID, cpID string) (hyperv.CapturedCheckpoint, error) {
		h.mu.Lock()
		h.captures++
		h.mu.Unlock()
		if vmID != cpVMID {
			return hyperv.CapturedCheckpoint{}, errors.New("stub: capture of another VM " + vmID)
		}
		if h.captureFn != nil {
			return h.captureFn()
		}
		return h.capture, nil
	}
	deleteBackupCheckpoint = func(ctx context.Context, vmID, cpID, name string, notBefore time.Time) (hyperv.CheckpointDeletion, error) {
		h.mu.Lock()
		h.deleteCtxErrs = append(h.deleteCtxErrs, ctx.Err())
		h.mu.Unlock()
		return h.host.del(ctx, vmID, cpID, name, notBefore)
	}

	h.retrier = newCheckpointCleanupRetrier(5*time.Millisecond, 300*time.Millisecond)
	checkpointCleanupRetries = h.retrier
	// Registered after the seams: runs before they are put back.
	t.Cleanup(h.retrier.wait)
	return h
}

func (h *cpHarness) write(p, content string) {
	h.t.Helper()
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		h.t.Fatal(err)
	}
}

func (h *cpHarness) disk(name string) string {
	p := filepath.Join(h.vhdDir, name)
	h.write(p, "disk bytes of "+name)
	return p
}

// defaultCreate takes the checkpoint on the fake host: a ProductionOnly one
// reports no saved memory, a Standard one reports saved memory.
func (h *cpHarness) defaultCreate(r hyperv.CheckpointRequest, n int) (hyperv.CreatedCheckpoint, error) {
	id := cpID1
	if n > 1 {
		id = cpID2
	}
	h.host.mu.Lock()
	h.host.checkpoints = append(h.host.checkpoints, stubCheckpoint{vmID: r.VMID, id: id, name: r.Name, created: time.Now().UTC()})
	h.host.mu.Unlock()
	saved := r.Type == "Standard"
	return hyperv.CreatedCheckpoint{
		CheckpointID: id, Name: r.Name, OriginalCheckpointType: "Production", IsSaved: &saved,
		LiveDiskPaths: h.live, CreationTime: time.Now().UTC(),
	}, nil
}

func (h *cpHarness) manager(agentID string) *backup.BackupManager {
	return backup.NewBackupManager(backup.BackupConfig{Provider: h.provider, StagingDir: h.t.TempDir(), AgentID: agentID})
}

func cpPayload(t *testing.T, extra map[string]any) json.RawMessage {
	t.Helper()
	m := map[string]any{"jobId": attestTestJobID, "vmName": checkpointTestVM, "backupMethod": "checkpoint", "consistencyType": "application"}
	for k, v := range extra {
		if v == nil {
			delete(m, k)
			continue
		}
		m[k] = v
	}
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func (h *cpHarness) run(ctx context.Context, extra map[string]any) (bool, string, string) {
	h.t.Helper()
	res := execHypervBackup(ctx, cpPayload(h.t, extra), h.manager(attestTestAgentID))
	return res.Success, res.Stdout, res.Stderr
}

func (h *cpHarness) createCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.creates)
}

func (h *cpHarness) firstName() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.creates) == 0 {
		h.t.Fatal("no checkpoint was created")
	}
	return h.creates[0].Name
}

// storedKeys lists every object under snapshots/.
func (h *cpHarness) storedKeys() []string {
	h.t.Helper()
	keys, err := h.local.List("snapshots")
	if err != nil {
		h.t.Fatal(err)
	}
	slices.Sort(keys)
	return keys
}

func (h *cpHarness) journal() []checkpointJournalEntry {
	h.t.Helper()
	entries, err := journalEntries()
	if err != nil {
		h.t.Fatal(err)
	}
	return entries
}

// assertNoExport fails when the run reached the export path's seams.
func (h *cpHarness) assertNoExport() {
	h.t.Helper()
	if h.estimate.Load() != 0 || h.export.exportCalls != 0 {
		h.t.Fatalf("checkpoint run reached the export path: estimate %d, export %d", h.estimate.Load(), h.export.exportCalls)
	}
}

type cpResult struct {
	SnapshotID string         `json:"snapshotId"`
	BackupType string         `json:"backupType"`
	Metadata   map[string]any `json:"metadata"`
	Snapshot   struct {
		ID    string                  `json:"id"`
		Size  int64                   `json:"size"`
		Files []hyperv.CheckpointFile `json:"files"`
	} `json:"snapshot"`
	Warning     string          `json:"warning"`
	Attestation json.RawMessage `json:"attestation"`
}

func decodeCPResult(t *testing.T, stdout string) cpResult {
	t.Helper()
	var r cpResult
	if err := json.Unmarshal([]byte(stdout), &r); err != nil {
		t.Fatalf("decode result: %v\n%s", err, stdout)
	}
	return r
}

func (h *cpHarness) storedManifest(id string) hyperv.CheckpointManifest {
	h.t.Helper()
	var m hyperv.CheckpointManifest
	if err := json.Unmarshal(downloadStored(h.t, h.local, path.Join("snapshots", id, "manifest.json")), &m); err != nil {
		h.t.Fatal(err)
	}
	if err := m.Validate(id); err != nil {
		h.t.Fatalf("stored manifest does not validate: %v", err)
	}
	return m
}

// hookProvider is a local store whose uploads run onUpload first.
type hookProvider struct {
	*providers.LocalProvider
	onUpload func(ctx context.Context, local, remote string) error
}

func (p *hookProvider) UploadWithDigest(ctx context.Context, l, r string) (providers.UploadDigest, error) {
	if p.onUpload != nil {
		if err := p.onUpload(ctx, l, r); err != nil {
			return providers.UploadDigest{}, err
		}
	}
	return p.LocalProvider.UploadWithDigest(ctx, l, r)
}

// sessionIDProvider is a local store that issues a snapshot id, like the
// brokered writer.
type sessionIDProvider struct {
	*providers.LocalProvider
	id string
}

func (p *sessionIDProvider) SnapshotID() string { return p.id }
func (p *sessionIDProvider) ResumeSnapshot(context.Context, string) (providers.ResumeMode, error) {
	return 0, errors.New("stub: not resumable")
}

// plainStoreProvider stores objects but cannot report an upload's digest.
type plainStoreProvider struct{ inner *providers.LocalProvider }

func (p plainStoreProvider) Upload(l, r string) error         { return p.inner.Upload(l, r) }
func (p plainStoreProvider) Download(r, l string) error       { return p.inner.Download(r, l) }
func (p plainStoreProvider) List(pr string) ([]string, error) { return p.inner.List(pr) }
func (p plainStoreProvider) Delete(r string) error            { return p.inner.Delete(r) }

func TestExecHypervCheckpointBackup_UploadsEveryAncestorAndCheckpointConfig(t *testing.T) {
	h := newCPHarness(t)
	ok, stdout, stderr := h.run(context.Background(), nil)
	if !ok {
		t.Fatalf("expected success, got %q", stderr)
	}
	h.assertNoExport()
	res := decodeCPResult(t, stdout)
	id := res.SnapshotID
	want := []string{
		"snapshots/" + id + "/files/Virtual Hard Disks/APP01.vhdx",
		"snapshots/" + id + "/files/Virtual Hard Disks/APP01_A.vhdx",
		"snapshots/" + id + "/files/Virtual Hard Disks/APP01_B.vhdx",
		"snapshots/" + id + "/files/Virtual Hard Disks/data.vhdx",
		"snapshots/" + id + "/files/Virtual Machines/" + cpID1 + ".VMRS",
		"snapshots/" + id + "/files/Virtual Machines/" + cpID1 + ".vmcx",
		"snapshots/" + id + "/files/Virtual Machines/" + cpID1 + ".vmgs",
		"snapshots/" + id + "/manifest.json",
	}
	if got := h.storedKeys(); !slices.Equal(got, want) {
		t.Fatalf("stored objects =\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	for _, k := range h.storedKeys() {
		if strings.Contains(k, "LIVE") {
			t.Fatalf("a live differencing disk was uploaded: %s", k)
		}
	}

	m := h.storedManifest(id)
	if m.BackupKind != "hyperv_checkpoint" || m.CheckpointSchemaVersion != 1 || m.VMID != cpVMID || m.VMName != checkpointTestVM ||
		m.CheckpointID != cpID1 || m.CheckpointName != h.firstName() || m.CheckpointType != "ProductionOnly" ||
		m.ConsistencyType != "application" || m.OriginalCheckpointType != "Production" || m.Generation != 2 ||
		m.ConfigurationVersion != "9.0" || !m.VTPM {
		t.Fatalf("manifest header %+v", m)
	}
	// Nodes in capture order, each chain base to leaf.
	type node struct{ id, parent, path, typ string }
	var nodes []node
	for _, d := range m.Disks {
		parent := ""
		if d.ParentNodeID != nil {
			parent = *d.ParentNodeID
		}
		nodes = append(nodes, node{d.NodeID, parent, d.RestorePath, d.DiskType})
	}
	wantNodes := []node{
		{"d0", "", "Virtual Hard Disks/APP01.vhdx", "Dynamic"},
		{"d1", "d0", "Virtual Hard Disks/APP01_A.vhdx", "Differencing"},
		{"d2", "d1", "Virtual Hard Disks/APP01_B.vhdx", "Differencing"},
		{"d3", "", "Virtual Hard Disks/data.vhdx", "Fixed"},
	}
	if !slices.Equal(nodes, wantNodes) {
		t.Fatalf("disk nodes = %+v, want %+v", nodes, wantNodes)
	}
	if len(m.Attachments) != 2 || m.Attachments[0].LeafNodeID != "d2" || m.Attachments[1].LeafNodeID != "d3" ||
		m.Attachments[1].ControllerLocation != 1 || m.Attachments[0].ConfigDiskPath != h.capture.Attachments[0].Path {
		t.Fatalf("attachments %+v", m.Attachments)
	}
	// Every file's checksum and size describe the stored bytes; its modTime
	// is the source's.
	var sum int64
	for _, f := range m.Files {
		stored := downloadStored(t, h.local, f.BackupPath)
		if sha256Hex(stored) != f.Checksum || int64(len(stored)) != f.Size {
			t.Fatalf("%s: manifest %s/%d, stored %s/%d", f.BackupPath, f.Checksum, f.Size, sha256Hex(stored), len(stored))
		}
		if f.ModTime.IsZero() || f.ModTime.Location() != time.UTC {
			t.Fatalf("%s: modTime %v, want the source's in UTC", f.SourcePath, f.ModTime)
		}
		sum += f.Size
	}
	if m.Size != sum || res.Snapshot.Size != sum {
		t.Fatalf("size: manifest %d, result %d, want %d", m.Size, res.Snapshot.Size, sum)
	}
	if !slices.Equal(res.Snapshot.Files, m.Files) {
		t.Fatalf("result files differ from the manifest's:\n%+v\n%+v", res.Snapshot.Files, m.Files)
	}

	// Result shape.
	if res.BackupType != "application" {
		t.Fatalf("backupType %q", res.BackupType)
	}
	md := res.Metadata
	for k, v := range map[string]any{
		"backupKind": "hyperv_checkpoint", "vmId": cpVMID, "vmName": checkpointTestVM,
		"checkpointType": "ProductionOnly", "consistencyType": "application",
		"checkpointSchemaVersion": float64(1), "diskCount": float64(4), "vtpm": true,
		"storagePrefix": "snapshots/" + id,
	} {
		if md[k] != v {
			t.Fatalf("metadata[%s] = %#v, want %#v (metadata %v)", k, md[k], v, md)
		}
	}
	if _, ok := md["durationMs"].(float64); !ok {
		t.Fatalf("metadata durationMs %#v", md["durationMs"])
	}
	if res.Warning != "" {
		t.Fatalf("unexpected warning %q", res.Warning)
	}
	statementFromResult(t, stdout, h.local, id)

	// Cleanup after success: deleted by GUID on a live context, merged,
	// journal empty, no retrier.
	_, deletes, _ := h.host.calls()
	if !slices.Equal(deletes, []string{cpVMID + "/" + cpID1}) {
		t.Fatalf("deletes %v", deletes)
	}
	if got := h.journal(); len(got) != 0 {
		t.Fatalf("journal not cleared: %+v", got)
	}
	if h.creates[0].Type != "ProductionOnly" || h.creates[0].VMID != cpVMID || !hyperv.ValidBackupCheckpointName(h.creates[0].Name) {
		t.Fatalf("create request %+v", h.creates[0])
	}
}

func TestExecHypervCheckpointBackup_UsesTheBrokeredSessionSnapshotID(t *testing.T) {
	h := newCPHarness(t)
	h.provider = &sessionIDProvider{LocalProvider: h.local, id: "sess-snap-123"}
	ok, stdout, stderr := h.run(context.Background(), nil)
	if !ok {
		t.Fatalf("expected success, got %q", stderr)
	}
	res := decodeCPResult(t, stdout)
	if res.SnapshotID != "sess-snap-123" || res.Snapshot.ID != "sess-snap-123" {
		t.Fatalf("snapshot id %q / %q, want the session's", res.SnapshotID, res.Snapshot.ID)
	}
	keys := h.storedKeys()
	if len(keys) != 8 {
		t.Fatalf("stored %v", keys)
	}
	for _, k := range keys {
		if !strings.HasPrefix(k, "snapshots/sess-snap-123/") {
			t.Fatalf("key %s is not under the session's snapshot id", k)
		}
	}
	h.storedManifest("sess-snap-123")
	statementFromResult(t, stdout, h.local, "sess-snap-123")
}

func TestExecHypervCheckpointBackup_RequiresJobID(t *testing.T) {
	const want = "hyperv_checkpoint_unsupported: this backup was dispatched without a job id, so its snapshot could not be attested. Update the Breeze server, then try again."
	t.Run("no job id", func(t *testing.T) {
		h := newCPHarness(t)
		ok, _, stderr := h.run(context.Background(), map[string]any{"jobId": nil})
		if ok || stderr != want {
			t.Fatalf("got success=%v %q, want %q", ok, stderr, want)
		}
		if h.createCount() != 0 || h.probes != 0 {
			t.Fatalf("refusal came after the probe (%d) or a create (%d)", h.probes, h.createCount())
		}
	})
	t.Run("no agent id", func(t *testing.T) {
		h := newCPHarness(t)
		res := execHypervBackup(context.Background(), cpPayload(t, nil), h.manager(""))
		if res.Success || res.Stderr != want {
			t.Fatalf("got success=%v %q, want %q", res.Success, res.Stderr, want)
		}
		if h.createCount() != 0 || h.probes != 0 {
			t.Fatalf("refusal came after the probe (%d) or a create (%d)", h.probes, h.createCount())
		}
	})
}

func TestExecHypervCheckpointBackup_FallbackProviderRefusedBeforeCheckpoint(t *testing.T) {
	h := newCPHarness(t)
	h.provider = providers.NewFallbackProvider(plainStoreProvider{inner: h.local}, privateTestLocalProvider(t, t.TempDir()))
	ok, _, stderr := h.run(context.Background(), nil)
	const want = "hyperv_checkpoint_unsupported: this backup destination cannot read a VM disk in place (*providers.FallbackProvider); the checkpoint method never stages a local copy. Use the export method for this destination."
	if ok || stderr != want {
		t.Fatalf("got success=%v %q, want %q", ok, stderr, want)
	}
	if h.createCount() != 0 || h.probes != 0 {
		t.Fatalf("refusal came after the probe (%d) or a create (%d)", h.probes, h.createCount())
	}
	h.assertNoExport()
}

func TestExecHypervCheckpointBackup_RefusesAnUnsupportedVMBeforeTheLock(t *testing.T) {
	h := newCPHarness(t)
	h.probe.PassThroughDisks = 1
	ok, _, stderr := h.run(context.Background(), nil)
	want := `hyperv_checkpoint_unsupported: VM "Accounting VM" has 1 pass-through disk(s), which a checkpoint cannot include. Back it up with the export method, or back up that disk's data from inside the VM.`
	if ok || stderr != want {
		t.Fatalf("got success=%v %q, want %q", ok, stderr, want)
	}
	if h.createCount() != 0 {
		t.Fatal("a checkpoint was created for a refused VM")
	}
	if _, err := os.Stat(hypervVMLockPath(cpVMID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the VM lock was taken before the refusal: %v", err)
	}
}

func TestExecHypervCheckpointBackup_BaselineTakenAfterCapture(t *testing.T) {
	t.Run("rewrite before the baseline is fine", func(t *testing.T) {
		h := newCPHarness(t)
		base := h.capture.Chains[h.capture.Attachments[0].Path][2].Path
		h.captureFn = func() (hyperv.CapturedCheckpoint, error) {
			// The checkpoint settles the file; the baseline must be
			// taken after this.
			later := time.Now().Add(time.Hour)
			if err := os.Chtimes(base, later, later); err != nil {
				t.Fatal(err)
			}
			return h.capture, nil
		}
		ok, stdout, stderr := h.run(context.Background(), nil)
		if !ok {
			t.Fatalf("expected success, got %q", stderr)
		}
		m := h.storedManifest(decodeCPResult(t, stdout).SnapshotID)
		info, err := os.Stat(base)
		if err != nil {
			t.Fatal(err)
		}
		for _, f := range m.Files {
			if f.SourcePath == "Virtual Hard Disks/APP01.vhdx" && !f.ModTime.Equal(info.ModTime().UTC()) {
				t.Fatalf("modTime %v, want the post-capture %v", f.ModTime, info.ModTime().UTC())
			}
		}
	})
	t.Run("rewrite during the upload fails and deletes the checkpoint", func(t *testing.T) {
		h := newCPHarness(t)
		data := h.capture.Attachments[1].Path
		h.provider = &hookProvider{LocalProvider: h.local, onUpload: func(_ context.Context, local, _ string) error {
			if local == data {
				h.write(data, "rewritten while the upload ran, longer than before")
			}
			return nil
		}}
		ok, _, stderr := h.run(context.Background(), nil)
		if ok || !strings.Contains(stderr, backup.ErrSourceChanged.Error()) || !strings.Contains(stderr, data) {
			t.Fatalf("got success=%v %q, want a failure naming the changed source", ok, stderr)
		}
		if strings.Contains(stderr, "could not be deleted") {
			t.Fatalf("cleanup reported a failed delete: %q", stderr)
		}
		_, deletes, _ := h.host.calls()
		if !slices.Equal(deletes, []string{cpVMID + "/" + cpID1}) {
			t.Fatalf("deletes %v", deletes)
		}
		if keys := h.storedKeys(); len(keys) != 0 {
			t.Fatalf("uploaded objects left behind: %v", keys)
		}
		if got := h.journal(); len(got) != 0 {
			t.Fatalf("journal not cleared: %+v", got)
		}
	})
}

func TestExecHypervCheckpointBackup_ProductionRefusedNamesGuestCause(t *testing.T) {
	cases := []struct{ name, guest, fix string }{
		{"windows", cpGuest, winFix},
		{"linux", "Ubuntu 22.04.3 LTS", linuxFix},
		{"red hat", "Red Hat Enterprise Linux 9.2", linuxFix},
		{"unknown", "", winFix + " If it is a Linux guest: " + linuxFix},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newCPHarness(t)
			h.probe.GuestOS = tc.guest
			h.createFn = func(hyperv.CheckpointRequest, int) (hyperv.CreatedCheckpoint, error) {
				return hyperv.CreatedCheckpoint{}, errors.New(cpRefusal + "\nAt line:12 char:3\n+   Checkpoint-VM -VM $vm")
			}
			ok, _, stderr := h.run(context.Background(), nil)
			want := `hyperv_checkpoint_consistency: Hyper-V could not take an application-consistent (production) checkpoint of VM "Accounting VM": ` + cpCause + ". " + tc.fix + " Or back it up with the export method."
			if ok || stderr != want {
				t.Fatalf("got success=%v\n%q\nwant\n%q", ok, stderr, want)
			}
			if keys := h.storedKeys(); len(keys) != 0 {
				t.Fatalf("objects uploaded: %v", keys)
			}
			if got := h.journal(); len(got) != 0 {
				t.Fatalf("journal not cleared: %+v", got)
			}
			finds, deletes, restores := h.host.calls()
			if len(finds) != 1 || len(deletes) != 0 {
				t.Fatalf("finds %v deletes %v: want one ownership lookup and no delete", finds, deletes)
			}
			if !slices.Equal(restores, []string{cpVMID + "=Production"}) {
				t.Fatalf("checkpoint type restores %v", restores)
			}
		})
	}
}

func TestExecHypervCheckpointBackup_IsSavedNotConfirmedRefused(t *testing.T) {
	yes := true
	for _, tc := range []struct {
		name    string
		isSaved *bool
	}{{"true", &yes}, {"nil", nil}} {
		t.Run(tc.name, func(t *testing.T) {
			h := newCPHarness(t)
			h.createFn = func(r hyperv.CheckpointRequest, n int) (hyperv.CreatedCheckpoint, error) {
				c, err := h.defaultCreate(r, n)
				c.IsSaved = tc.isSaved
				return c, err
			}
			ok, _, stderr := h.run(context.Background(), map[string]any{"allowCrashConsistent": true})
			const want = `hyperv_checkpoint_consistency: Hyper-V did not confirm that the checkpoint of VM "Accounting VM" holds no saved memory, so it is not treated as a production checkpoint; it was deleted and nothing was uploaded.`
			if ok || stderr != want {
				t.Fatalf("got success=%v %q, want %q", ok, stderr, want)
			}
			_, deletes, _ := h.host.calls()
			if !slices.Equal(deletes, []string{cpVMID + "/" + cpID1}) {
				t.Fatalf("deletes %v, want by GUID", deletes)
			}
			if h.createCount() != 1 || h.captures != 0 {
				t.Fatalf("creates %d captures %d after an unconfirmed checkpoint", h.createCount(), h.captures)
			}
			if keys := h.storedKeys(); len(keys) != 0 {
				t.Fatalf("objects uploaded: %v", keys)
			}
			if got := h.journal(); len(got) != 0 {
				t.Fatalf("journal not cleared: %+v", got)
			}
		})
	}
}

func TestExecHypervCheckpointBackup_CreateErrorRecoversAnOwnedCheckpoint(t *testing.T) {
	refused := `hyperv_checkpoint_consistency: Hyper-V could not take an application-consistent (production) checkpoint of VM "Accounting VM": `
	t.Run("no id: found by the intent and deleted", func(t *testing.T) {
		h := newCPHarness(t)
		h.createFn = func(r hyperv.CheckpointRequest, n int) (hyperv.CreatedCheckpoint, error) {
			_, _ = h.defaultCreate(r, n) // it exists, but the script failed
			return hyperv.CreatedCheckpoint{}, errors.New("powershell.exe timed out after 10m0s: ")
		}
		ok, _, stderr := h.run(context.Background(), nil)
		want := refused + "powershell.exe timed out after 10m0s. " + winFix + " Or back it up with the export method."
		if ok || stderr != want {
			t.Fatalf("got success=%v\n%q\nwant\n%q", ok, stderr, want)
		}
		finds, deletes, _ := h.host.calls()
		if !slices.Equal(finds, []string{cpVMID + "/" + h.firstName()}) || !slices.Equal(deletes, []string{cpVMID + "/" + cpID1}) {
			t.Fatalf("finds %v deletes %v", finds, deletes)
		}
		if got := h.journal(); len(got) != 0 {
			t.Fatalf("journal not cleared: %+v", got)
		}
	})
	t.Run("error carries the id: deleted by GUID", func(t *testing.T) {
		h := newCPHarness(t)
		h.createFn = func(r hyperv.CheckpointRequest, n int) (hyperv.CreatedCheckpoint, error) {
			c, _ := h.defaultCreate(r, n)
			return c, &hyperv.CheckpointCreateIncompleteError{CheckpointID: c.CheckpointID, Reason: "the VM's live disks did not all switch to new differencing disks within 60 s"}
		}
		ok, _, stderr := h.run(context.Background(), nil)
		if ok || !strings.HasPrefix(stderr, refused+"hyperv: backup checkpoint "+cpID1+" was created, but the VM's live disks did not all switch") {
			t.Fatalf("got success=%v %q", ok, stderr)
		}
		finds, deletes, _ := h.host.calls()
		if len(finds) != 0 || !slices.Equal(deletes, []string{cpVMID + "/" + cpID1}) {
			t.Fatalf("finds %v deletes %v, want a delete by GUID only", finds, deletes)
		}
		if got := h.journal(); len(got) != 0 {
			t.Fatalf("journal not cleared: %+v", got)
		}
	})
	t.Run("not provably ours: left in place", func(t *testing.T) {
		h := newCPHarness(t)
		h.createFn = func(r hyperv.CheckpointRequest, _ int) (hyperv.CreatedCheckpoint, error) {
			h.host.mu.Lock()
			h.host.checkpoints = append(h.host.checkpoints, stubCheckpoint{vmID: r.VMID, id: cpID1, name: r.Name, created: time.Now().Add(-2 * time.Hour)})
			h.host.mu.Unlock()
			return hyperv.CreatedCheckpoint{}, errors.New(cpRefusal)
		}
		ok, _, stderr := h.run(context.Background(), nil)
		name := h.firstName()
		// No retry can delete it, so the message promises none.
		if ok || !strings.HasPrefix(stderr, refused+cpCause+". "+winFix+" Or back it up with the export method. The backup checkpoint \""+name+"\" was left in place (a checkpoint with its name exists but is not provably this helper's: it was created at ") ||
			!strings.HasSuffix(stderr, "). Delete it in Hyper-V Manager; this VM's next backup waits until it is gone.") || strings.Contains(stderr, "retries") {
			t.Fatalf("got success=%v %q", ok, stderr)
		}
		if _, deletes, _ := h.host.calls(); len(deletes) != 0 {
			t.Fatalf("a checkpoint not provably ours was deleted: %v", deletes)
		}
		h.retrier.wait()
		if got := h.journal(); len(got) != 1 || got[0].CheckpointID != "" || got[0].CheckpointName != name {
			t.Fatalf("journal %+v, want the intent kept", got)
		}
		if finds, deletes, _ := h.host.calls(); len(deletes) != 0 || len(finds) != 1 {
			t.Fatalf("finds %v deletes %v: want the run's lookup only (no retrier)", finds, deletes)
		}
	})
}

func TestExecHypervCheckpointBackup_StandardNeedsPermissionAndRestorable(t *testing.T) {
	for _, allow := range []bool{false, true} {
		for _, restorable := range []bool{false, true} {
			for _, consistency := range []string{"application", "crash"} {
				name := map[bool]string{false: "deny", true: "allow"}[allow] + "/" +
					map[bool]string{false: "unrestorable", true: "restorable"}[restorable] + "/" + consistency
				t.Run(name, func(t *testing.T) {
					h := newCPHarness(t)
					checkpointCrashConsistentRestorable = restorable
					h.createFn = func(r hyperv.CheckpointRequest, n int) (hyperv.CreatedCheckpoint, error) {
						if r.Type == "ProductionOnly" {
							return hyperv.CreatedCheckpoint{}, errors.New(cpRefusal)
						}
						return h.defaultCreate(r, n)
					}
					ok, stdout, stderr := h.run(context.Background(), map[string]any{"allowCrashConsistent": allow, "consistencyType": consistency})
					var types []string
					for _, r := range h.creates {
						types = append(types, r.Type)
					}
					if !allow || !restorable {
						want := `hyperv_checkpoint_consistency: Hyper-V could not take an application-consistent (production) checkpoint of VM "Accounting VM": ` + cpCause + ". " + winFix + " Or back it up with the export method."
						if ok || stderr != want {
							t.Fatalf("got success=%v %q, want %q", ok, stderr, want)
						}
						if !slices.Equal(types, []string{"ProductionOnly"}) {
							t.Fatalf("creates %v, want ProductionOnly only", types)
						}
						return
					}
					if !ok {
						t.Fatalf("expected a crash-consistent success, got %q", stderr)
					}
					if !slices.Equal(types, []string{"ProductionOnly", "Standard"}) || h.creates[0].Name == h.creates[1].Name {
						t.Fatalf("creates %+v, want ProductionOnly then Standard under a new name", h.creates)
					}
					res := decodeCPResult(t, stdout)
					if res.Metadata["consistencyType"] != "crash" || res.Metadata["checkpointType"] != "Standard" {
						t.Fatalf("metadata %v", res.Metadata)
					}
					if !strings.Contains(res.Warning, "crash-consistent") {
						t.Fatalf("warning %q does not say the backup is crash-consistent", res.Warning)
					}
					m := h.storedManifest(res.SnapshotID)
					if m.ConsistencyType != "crash" || m.CheckpointType != "Standard" || m.CheckpointID != cpID2 || m.CheckpointName != h.creates[1].Name {
						t.Fatalf("manifest header %+v", m)
					}
					for _, k := range h.storedKeys() {
						if strings.HasSuffix(strings.ToLower(k), ".vmrs") {
							t.Fatalf("saved memory was uploaded: %s", k)
						}
					}
					for _, f := range m.Files {
						if f.Role == hyperv.RoleVMRS {
							t.Fatal("manifest lists a vmrs file")
						}
					}
					if got := h.journal(); len(got) != 0 {
						t.Fatalf("journal not cleared: %+v", got)
					}
				})
			}
		}
	}
}

func TestExecHypervCheckpointBackup_StandardChecksSavedMemorySpace(t *testing.T) {
	h := newCPHarness(t)
	checkpointCrashConsistentRestorable = true
	h.probe.MemoryAssigned = 4000 * gib
	h.createFn = func(r hyperv.CheckpointRequest, n int) (hyperv.CreatedCheckpoint, error) {
		if r.Type == "ProductionOnly" {
			return hyperv.CreatedCheckpoint{}, errors.New(cpRefusal)
		}
		return h.defaultCreate(r, n)
	}
	ok, _, stderr := h.run(context.Background(), map[string]any{"allowCrashConsistent": true})
	want := `staging_volume_low: not enough free space on /D to save the memory of VM "Accounting VM" for a crash-consistent checkpoint (needs about 4200.0 GiB). Free up space there, or back this VM up with the export method.`
	if ok || stderr != want {
		t.Fatalf("got success=%v %q, want %q", ok, stderr, want)
	}
	if h.createCount() != 1 {
		t.Fatalf("creates %d, want no Standard attempt", h.createCount())
	}
}

// tripGuardOnFirstDisk makes the first disk upload drop the volume below the
// guard's floor and block until the guard stops it.
func tripGuardOnFirstDisk(h *cpHarness) {
	h.provider = &hookProvider{LocalProvider: h.local, onUpload: func(ctx context.Context, _, remote string) error {
		if strings.Contains(remote, "/Virtual Hard Disks/") {
			h.low.Store(true)
			<-ctx.Done()
			return ctx.Err()
		}
		return nil
	}}
}

func TestExecHypervCheckpointBackup_GuardAbortReportsActualCleanup(t *testing.T) {
	const stopped = `staging_volume_low: the checkpoint backup of VM "Accounting VM" was stopped because free space on /D (the volume holding its virtual disks) fell to 3.0 GiB, below the 10.0 GiB floor.`
	t.Run("deleted and merged", func(t *testing.T) {
		h := newCPHarness(t)
		tripGuardOnFirstDisk(h)
		ok, _, stderr := h.run(context.Background(), nil)
		want := stopped + ` The backup checkpoint was deleted and its changes merged back into the VM's disks. Free up space on /D, or back this VM up with the export method.`
		if ok || stderr != want {
			t.Fatalf("got success=%v\n%q\nwant\n%q", ok, stderr, want)
		}
		if keys := h.storedKeys(); len(keys) != 0 {
			t.Fatalf("uploaded objects left behind: %v", keys)
		}
		if got := h.journal(); len(got) != 0 {
			t.Fatalf("journal not cleared: %+v", got)
		}
	})
	t.Run("deleted, merge still running", func(t *testing.T) {
		h := newCPHarness(t)
		tripGuardOnFirstDisk(h)
		h.host.merging = func(int) bool { return true }
		checkpointMergeWait = 20 * time.Millisecond
		ok, _, stderr := h.run(context.Background(), nil)
		want := stopped + ` The backup checkpoint was deleted; Hyper-V is still merging its changes back into the VM's disks, which needs more space on /D. Free up space there now.`
		if ok || stderr != want {
			t.Fatalf("got success=%v\n%q\nwant\n%q", ok, stderr, want)
		}
		if keys := h.storedKeys(); len(keys) != 0 {
			t.Fatalf("uploaded objects left behind: %v", keys)
		}
		if got := h.journal(); len(got) != 1 || got[0].State != checkpointStateMerging || got[0].CheckpointID != cpID1 {
			t.Fatalf("journal %+v, want the entry kept as merging", got)
		}
		h.host.mu.Lock()
		watched := h.host.mergeLeaves[0]
		h.host.mu.Unlock()
		if !slices.Equal(watched, h.live) {
			t.Fatalf("merge watched %v, want the live differencing disks %v", watched, h.live)
		}
	})
	t.Run("not deleted", func(t *testing.T) {
		h := newCPHarness(t)
		tripGuardOnFirstDisk(h)
		h.host.deleteErrs = []error{errors.New("stub: delete refused\nAt line:3 char:1")}
		ok, _, stderr := h.run(context.Background(), nil)
		want := stopped + ` The backup checkpoint "` + h.firstName() + `" could not be deleted (stub: delete refused); its disk keeps growing on /D until it is. The agent retries; you can also delete it in Hyper-V Manager.`
		if ok || stderr != want {
			t.Fatalf("got success=%v\n%q\nwant\n%q", ok, stderr, want)
		}
		if keys := h.storedKeys(); len(keys) != 0 {
			t.Fatalf("uploaded objects left behind: %v", keys)
		}
		// The retrier deletes it once the delete works again.
		h.retrier.wait()
		if got := h.journal(); len(got) != 0 {
			t.Fatalf("journal %+v after the retrier", got)
		}
		if _, deletes, _ := h.host.calls(); len(deletes) != 2 {
			t.Fatalf("deletes %v, want the run's and the retrier's", deletes)
		}
	})
}

func TestExecHypervCheckpointBackup_UnresolvedLeftoverRefusesRun(t *testing.T) {
	h := newCPHarness(t)
	const leftover = "2b3c4d5e-6f70-4182-93a4-b5c6d7e8f901"
	h.host.checkpoints = []stubCheckpoint{{vmID: cpVMID, id: leftover, name: jName(7), created: time.Now()}}
	h.host.deleteErrs = []error{errors.New("stub: delete refused")}
	if err := journalPut(checkpointJournalEntry{VMID: cpVMID, VMName: checkpointTestVM, CheckpointName: jName(7), CheckpointID: leftover, State: checkpointStateLive, IntentAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	ok, _, stderr := h.run(context.Background(), nil)
	if ok || !strings.HasPrefix(stderr, `the previous backup checkpoint of VM "Accounting VM" is still being cleaned up (`) ||
		!strings.Contains(stderr, "stub: delete refused") ||
		!strings.HasSuffix(stderr, "); this backup will run once it is gone") {
		t.Fatalf("got success=%v %q", ok, stderr)
	}
	if h.createCount() != 0 {
		t.Fatal("a checkpoint was created while the previous one was unresolved")
	}
	h.retrier.wait()
	if got := h.journal(); len(got) != 0 {
		t.Fatalf("the retrier did not finish the cleanup: %+v", got)
	}
}

func TestExecHypervCheckpointBackup_RecoversALeftoverThenRuns(t *testing.T) {
	h := newCPHarness(t)
	const leftover = "2b3c4d5e-6f70-4182-93a4-b5c6d7e8f901"
	h.host.checkpoints = []stubCheckpoint{{vmID: cpVMID, id: leftover, name: jName(7), created: time.Now()}}
	if err := journalPut(checkpointJournalEntry{VMID: cpVMID, CheckpointName: jName(7), CheckpointID: leftover, State: checkpointStateLive, IntentAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	ok, _, stderr := h.run(context.Background(), nil)
	if !ok {
		t.Fatalf("expected success after recovering the leftover, got %q", stderr)
	}
	_, deletes, _ := h.host.calls()
	if !slices.Equal(deletes, []string{cpVMID + "/" + leftover, cpVMID + "/" + cpID1}) {
		t.Fatalf("deletes %v", deletes)
	}
}

func TestExecHypervCheckpointBackup_ConcurrentRunOfSameVMRefused(t *testing.T) {
	h := newCPHarness(t)
	release, err := backup.AcquireFileLock(hypervVMLockPath(cpVMID))
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	ok, _, stderr := h.run(context.Background(), nil)
	const want = `another backup of VM "Accounting VM" is running on this host; try again when it finishes`
	if ok || stderr != want {
		t.Fatalf("got success=%v %q, want %q", ok, stderr, want)
	}
	if h.createCount() != 0 {
		t.Fatal("a checkpoint was created while another run held the VM lock")
	}
}

func TestExecHypervCheckpointBackup_StopDeletesCheckpoint(t *testing.T) {
	h := newCPHarness(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	h.provider = &hookProvider{LocalProvider: h.local, onUpload: func(c context.Context, _, remote string) error {
		if strings.Contains(remote, "/Virtual Hard Disks/") {
			cancel()
			<-c.Done()
			return c.Err()
		}
		return nil
	}}
	ok, _, stderr := h.run(ctx, nil)
	const want = `backup stopped: the Hyper-V checkpoint backup of VM "Accounting VM" was cancelled. The backup checkpoint was deleted and its changes merged back into the VM's disks, and the partial upload was removed.`
	if ok || stderr != want {
		t.Fatalf("got success=%v\n%q\nwant\n%q", ok, stderr, want)
	}
	_, deletes, _ := h.host.calls()
	if !slices.Equal(deletes, []string{cpVMID + "/" + cpID1}) {
		t.Fatalf("deletes %v", deletes)
	}
	if len(h.deleteCtxErrs) != 1 || h.deleteCtxErrs[0] != nil {
		t.Fatalf("delete ran on a cancelled context: %v", h.deleteCtxErrs)
	}
	if keys := h.storedKeys(); len(keys) != 0 {
		t.Fatalf("uploaded objects left behind: %v", keys)
	}
	if got := h.journal(); len(got) != 0 {
		t.Fatalf("journal not cleared: %+v", got)
	}
}

func TestExecHypervCheckpointBackup_StopBeforeTheCheckpoint(t *testing.T) {
	h := newCPHarness(t)
	ctx, cancel := context.WithCancel(context.Background())
	probe := probeCheckpointVM
	probeCheckpointVM = func(c context.Context, name string) (hyperv.CheckpointProbe, error) {
		cancel()
		_, _ = probe(c, name)
		return hyperv.CheckpointProbe{}, c.Err()
	}
	ok, _, stderr := h.run(ctx, nil)
	const want = `backup stopped: the Hyper-V checkpoint backup of VM "Accounting VM" was cancelled before a checkpoint was taken`
	if ok || stderr != want {
		t.Fatalf("got success=%v %q, want %q", ok, stderr, want)
	}
	if h.createCount() != 0 {
		t.Fatal("a checkpoint was created after the stop")
	}
}

func TestExecHypervCheckpointBackup_MergeStillRunningKeepsJournal(t *testing.T) {
	h := newCPHarness(t)
	h.host.merging = func(int) bool { return true }
	checkpointMergeWait = 20 * time.Millisecond
	ok, stdout, stderr := h.run(context.Background(), nil)
	if !ok {
		t.Fatalf("expected success, got %q", stderr)
	}
	res := decodeCPResult(t, stdout)
	want := `the backup checkpoint "` + h.firstName() + `" of VM "Accounting VM" was deleted, but Hyper-V was still merging its changes back into the VM's disks when the backup finished; the agent keeps checking until the merge is over`
	if res.Warning != want {
		t.Fatalf("warning %q, want %q", res.Warning, want)
	}
	if res.Attestation == nil {
		t.Fatal("no attestation")
	}
	got := h.journal()
	if len(got) != 1 || got[0].State != checkpointStateMerging || got[0].CheckpointID != cpID1 {
		t.Fatalf("journal %+v, want the entry kept as merging", got)
	}
	h.host.mu.Lock()
	before := h.host.mergeCalls
	h.host.mu.Unlock()
	h.retrier.wait()
	h.host.mu.Lock()
	after := h.host.mergeCalls
	h.host.mu.Unlock()
	if after <= before {
		t.Fatalf("no retrier ran (merge checks %d before, %d after)", before, after)
	}
	if got := h.journal(); len(got) != 1 || got[0].State != checkpointStateMerging {
		t.Fatalf("journal %+v after the retrier gave up", got)
	}
}

func TestCheckpointCleanupRetrier_RetriesInProcess(t *testing.T) {
	h := newCPHarness(t)
	h.host.deleteErrs = []error{
		errors.New("stub: delete failed in the run"),
		errors.New("stub: retry 1 failed"),
		errors.New("stub: retry 2 failed"),
	}
	ok, stdout, stderr := h.run(context.Background(), nil)
	if !ok {
		t.Fatalf("expected success, got %q", stderr)
	}
	res := decodeCPResult(t, stdout)
	want := `the backup checkpoint "` + h.firstName() + `" of VM "Accounting VM" could not be deleted after the backup (stub: delete failed in the run); the agent retries, and you can also delete it in Hyper-V Manager`
	if res.Warning != want {
		t.Fatalf("warning %q, want %q", res.Warning, want)
	}
	if got := h.journal(); len(got) != 1 || got[0].CheckpointID != cpID1 {
		t.Fatalf("journal %+v, want the entry kept", got)
	}
	h.retrier.wait()
	if got := h.journal(); len(got) != 0 {
		t.Fatalf("journal %+v after the retries", got)
	}
	if _, deletes, _ := h.host.calls(); len(deletes) != 4 {
		t.Fatalf("deletes %v, want the run's, two failed retries and the one that worked", deletes)
	}
	h.host.mu.Lock()
	left := len(h.host.checkpoints)
	h.host.mu.Unlock()
	if left != 0 {
		t.Fatalf("%d checkpoints left on the host", left)
	}
}

func TestExecHypervCheckpointBackup_ManifestNamesAndChains(t *testing.T) {
	t.Run("same name in two folders gets the collision name", func(t *testing.T) {
		h := newCPHarness(t)
		other := filepath.Join(t.TempDir(), "data.vhdx")
		h.write(other, "a different data disk")
		h.capture.Attachments = append(h.capture.Attachments, hyperv.CapturedAttachment{ControllerType: "SCSI", ControllerNumber: 0, ControllerLocation: 2, Path: other})
		h.capture.Chains[other] = []hyperv.CapturedVHD{{Path: other, VHDFormat: "VHDX", VHDType: "Dynamic", FileSize: 10, Size: gib}}
		ok, stdout, stderr := h.run(context.Background(), nil)
		if !ok {
			t.Fatalf("expected success, got %q", stderr)
		}
		m := h.storedManifest(decodeCPResult(t, stdout).SnapshotID)
		if len(m.Disks) != 5 || m.Disks[3].RestorePath != "Virtual Hard Disks/data.vhdx" || m.Disks[4].RestorePath != "Virtual Hard Disks/data~4.vhdx" {
			t.Fatalf("disks %+v", m.Disks)
		}
	})
	t.Run("a shared base is one node", func(t *testing.T) {
		h := newCPHarness(t)
		base := h.capture.Chains[h.capture.Attachments[0].Path][2]
		second := h.disk("APP02.vhdx")
		h.capture.Attachments = append(h.capture.Attachments, hyperv.CapturedAttachment{ControllerType: "IDE", ControllerNumber: 0, ControllerLocation: 0, Path: second})
		h.capture.Chains[second] = []hyperv.CapturedVHD{
			{Path: second, VHDFormat: "VHDX", VHDType: "Differencing", FileSize: 10, Size: 40 * gib},
			{Path: strings.Replace(base.Path, "APP01.vhdx", "app01.VHDX", 1), VHDFormat: "VHDX", VHDType: "Dynamic", FileSize: 10, Size: 40 * gib},
		}
		ok, stdout, stderr := h.run(context.Background(), nil)
		if !ok {
			t.Fatalf("expected success, got %q", stderr)
		}
		m := h.storedManifest(decodeCPResult(t, stdout).SnapshotID)
		if len(m.Disks) != 5 || m.Disks[4].ParentNodeID == nil || *m.Disks[4].ParentNodeID != "d0" {
			t.Fatalf("disks %+v", m.Disks)
		}
	})
	t.Run("a name that cannot be stored fails before any upload", func(t *testing.T) {
		h := newCPHarness(t)
		bad := filepath.Join(h.vhdDir, "CON.vhdx")
		h.capture.Chains[h.capture.Attachments[1].Path] = []hyperv.CapturedVHD{{Path: h.capture.Attachments[1].Path, VHDFormat: "VHDX", VHDType: "Differencing", FileSize: 1, Size: gib}, {Path: bad, VHDFormat: "VHDX", VHDType: "Fixed", FileSize: 1, Size: gib}}
		ok, _, stderr := h.run(context.Background(), nil)
		if ok || !strings.HasPrefix(stderr, `the backup checkpoint of VM "Accounting VM" includes a virtual disk file whose name cannot be stored, so nothing was uploaded: disk file name "CON.vhdx"`) {
			t.Fatalf("got success=%v %q", ok, stderr)
		}
		if keys := h.storedKeys(); len(keys) != 0 {
			t.Fatalf("objects uploaded: %v", keys)
		}
		if _, deletes, _ := h.host.calls(); !slices.Equal(deletes, []string{cpVMID + "/" + cpID1}) {
			t.Fatalf("deletes %v", deletes)
		}
	})
	// A checkpoint disk file in the capture means a checkpoint appeared
	// between the probe and the backup's own checkpoint: its configuration
	// names a parent checkpoint, so the snapshot could not be restored
	// (W06 lab). Nothing is uploaded and the backup checkpoint is deleted.
	t.Run("a checkpoint disk file in the capture fails before any upload", func(t *testing.T) {
		h := newCPHarness(t)
		data := h.capture.Attachments[1].Path
		user := h.disk("data_7C1E.avhdx")
		h.capture.Chains[data] = []hyperv.CapturedVHD{
			{Path: data, VHDFormat: "VHDX", VHDType: "Differencing", FileSize: 1, Size: gib},
			{Path: user, VHDFormat: "VHDX", VHDType: "Differencing", FileSize: 1, Size: gib},
			{Path: h.disk("data_base.vhdx"), VHDFormat: "VHDX", VHDType: "Fixed", FileSize: 1, Size: gib},
		}
		ok, _, stderr := h.run(context.Background(), nil)
		want := `hyperv_checkpoint_unsupported: the backup checkpoint of VM "Accounting VM" includes the checkpoint disk file "data_7C1E.avhdx": a checkpoint was created for this VM after the backup checked it. A snapshot of it could not be restored, so nothing was uploaded. Delete the VM's checkpoints and run the backup again, or back it up with the export method.`
		if ok || stderr != want {
			t.Fatalf("got success=%v\n got %q\nwant %q", ok, stderr, want)
		}
		if keys := h.storedKeys(); len(keys) != 0 {
			t.Fatalf("objects uploaded: %v", keys)
		}
		if _, deletes, _ := h.host.calls(); !slices.Equal(deletes, []string{cpVMID + "/" + cpID1}) {
			t.Fatalf("deletes %v", deletes)
		}
	})
	t.Run("a long chain warns", func(t *testing.T) {
		h := newCPHarness(t)
		data := h.capture.Attachments[1].Path
		chain := []hyperv.CapturedVHD{}
		for i := 6; i >= 1; i-- {
			p := h.disk("data_" + string(rune('0'+i)) + ".vhdx")
			chain = append(chain, hyperv.CapturedVHD{Path: p, VHDFormat: "VHDX", VHDType: "Differencing", FileSize: 10, Size: 10 * gib})
		}
		chain[0].Path = data
		chain = append(chain, hyperv.CapturedVHD{Path: h.disk("data_base.vhdx"), VHDFormat: "VHDX", VHDType: "Fixed", FileSize: 10, Size: 10 * gib})
		h.capture.Chains[data] = chain
		ok, stdout, stderr := h.run(context.Background(), nil)
		if !ok {
			t.Fatalf("expected success, got %q", stderr)
		}
		res := decodeCPResult(t, stdout)
		want := `the disk at SCSI 0:1 of VM "Accounting VM" has a chain of 7 virtual disk files; a long chain of checkpoints slows the VM and makes its backups and restores larger. Delete the checkpoints you no longer need.`
		if res.Warning != want {
			t.Fatalf("warning %q, want %q", res.Warning, want)
		}
	})
}

func TestExecHypervCheckpointBackup_UnattestedSnapshotIsAFailure(t *testing.T) {
	h := newCPHarness(t)
	payload, err := json.Marshal(map[string]any{"jobId": `job "quoted"`, "vmName": checkpointTestVM, "backupMethod": "checkpoint"})
	if err != nil {
		t.Fatal(err)
	}
	res := execHypervBackup(context.Background(), payload, h.manager(attestTestAgentID))
	if res.Success || !strings.HasPrefix(res.Stderr, "snapshot could not be attested: attestation_unavailable: ") {
		t.Fatalf("got success=%v %q", res.Success, res.Stderr)
	}
	if keys := h.storedKeys(); len(keys) != 0 {
		t.Fatalf("objects left behind: %v", keys)
	}
	if _, deletes, _ := h.host.calls(); len(deletes) != 1 {
		t.Fatalf("deletes %v", deletes)
	}
}

func TestExecHypervBackup_ExportMethodUnchanged(t *testing.T) {
	type outcome struct {
		kind     string
		files    []string
		metaKeys []string
	}
	runExport := func(t *testing.T, method any) outcome {
		h := newCPHarness(t)
		// Re-point the export seams at a working export (newCPHarness
		// made them fail).
		rec := stubHypervSeams(t, func(string) (int64, error) { return gib, nil }, constFree(100*gib), nil, fakeExport(false))
		res := execHypervBackup(context.Background(), cpPayload(t, map[string]any{"backupMethod": method}), h.manager(attestTestAgentID))
		if !res.Success {
			t.Fatalf("export: %s", res.Stderr)
		}
		if rec.exportCalls != 1 {
			t.Fatalf("export calls %d", rec.exportCalls)
		}
		if h.probes != 0 || h.createCount() != 0 || h.captures != 0 {
			t.Fatalf("the export reached the checkpoint seams: probes %d creates %d captures %d", h.probes, h.createCount(), h.captures)
		}
		if _, err := os.Stat(hypervCheckpointJournalPath()); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("the export touched the checkpoint journal: %v", err)
		}
		var out struct {
			SnapshotID string         `json:"snapshotId"`
			Metadata   map[string]any `json:"metadata"`
		}
		if err := json.Unmarshal([]byte(res.Stdout), &out); err != nil {
			t.Fatal(err)
		}
		statementFromResult(t, res.Stdout, h.local, out.SnapshotID)
		o := outcome{kind: out.Metadata["backupKind"].(string)}
		for _, k := range h.storedKeys() {
			o.files = append(o.files, strings.TrimPrefix(k, "snapshots/"+out.SnapshotID+"/"))
		}
		for k := range out.Metadata {
			if k != "durationMs" {
				o.metaKeys = append(o.metaKeys, k)
			}
		}
		slices.Sort(o.metaKeys)
		return o
	}
	absent := runExport(t, nil)
	explicit := runExport(t, "export")
	if absent.kind != "hyperv_export" {
		t.Fatalf("backupKind %q", absent.kind)
	}
	if !slices.Equal(absent.files, explicit.files) || !slices.Equal(absent.metaKeys, explicit.metaKeys) || absent.kind != explicit.kind {
		t.Fatalf("absent and \"export\" differ:\n%+v\n%+v", absent, explicit)
	}
	if !slices.Equal(absent.files, []string{"files/Accounting VM/Virtual Hard Disks/disk.vhdx", "manifest.json"}) {
		t.Fatalf("export files %v", absent.files)
	}

	t.Run("unknown method", func(t *testing.T) {
		h := newCPHarness(t)
		ok, _, stderr := h.run(context.Background(), map[string]any{"backupMethod": "other"})
		if ok || stderr != `unknown Hyper-V backup method "other"` {
			t.Fatalf("got success=%v %q", ok, stderr)
		}
		h.assertNoExport()
		if h.probes != 0 {
			t.Fatal("an unknown method reached the checkpoint probe")
		}
	})
}

// The cause in the consistency copy is Hyper-V's own reason, not the Go and
// PowerShell wrappers around it. The error text below is what a
// ProductionOnly create returned on the lab host for a running VM whose guest
// has no VSS path (2026-12-04, nested).
func TestCheckpointCause_IsHyperVsReasonNotTheWrapper(t *testing.T) {
	labErr := errors.New("create backup checkpoint breeze-backup-4cde5f0c9af952ab987dcd0f19c26d01 of VM 066d7220-33f9-407f-99d7-f69ff68fadc7: " +
		`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe failed: exit status 1: Checkpoint-VM : Checkpoint operation failed.` + "\r\n" +
		"Production checkpoints cannot be created.\r\n" +
		"Checkpoint operation for 'APP01' failed. (Virtual machine ID \r\n066D7220-33F9-407F-99D7-F69FF68FADC7)\r\n" +
		"Production checkpoints cannot be created for 'APP01'. (Virtual machine ID \r\n066D7220-33F9-407F-99D7-F69FF68FADC7)\r\n" +
		"At line:11 char:3\r\n+   Checkpoint-VM -VM $vm -SnapshotName $cpName\r\n+   ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~\r\n" +
		"    + CategoryInfo          : InvalidOperation: (:) [Checkpoint-VM], VirtualizationException\r\n \r\n")
	if got, want := checkpointCause(labErr), "Checkpoint operation failed. Production checkpoints cannot be created"; got != want {
		t.Fatalf("checkpointCause = %q, want %q", got, want)
	}
	// An error with no PowerShell wrapper keeps its first meaningful line.
	if got, want := checkpointCause(errors.New("hyperv: not supported on this platform")), "hyperv: not supported on this platform"; got != want {
		t.Fatalf("checkpointCause = %q, want %q", got, want)
	}
	if got := checkpointCause(errors.New("  \n")); got != "no reason was given" {
		t.Fatalf("checkpointCause(blank) = %q", got)
	}
}

// A create the runner could not get Hyper-V's answer for may still produce a
// checkpoint after the run looked for it. The intent is kept (so the
// checkpoint, if it appears, is still provably ours) and the retrier keeps
// checking; a clean refusal with nothing found clears it, so the next run is
// not blocked.
func TestExecHypervCheckpointBackup_UncertainCreateKeepsTheIntent(t *testing.T) {
	t.Run("outcome unknown, nothing found yet", func(t *testing.T) {
		h := newCPHarness(t)
		timeout := errors.New("powershell.exe timed out after 10m0s: ")
		h.createFn = func(r hyperv.CheckpointRequest, _ int) (hyperv.CreatedCheckpoint, error) {
			return hyperv.CreatedCheckpoint{}, fmt.Errorf("create backup checkpoint %s of VM %s: %w", r.Name, r.VMID,
				errors.Join(hyperv.ErrCheckpointCreateOutcomeUnknown, timeout))
		}
		ok, _, stderr := h.run(context.Background(), nil)
		name := h.firstName()
		if ok || !strings.HasSuffix(stderr, ` The backup checkpoint "`+name+`" could not be deleted (the checkpoint's creation did not finish reporting; the agent checks again); the agent retries, and you can also delete it in Hyper-V Manager.`) {
			t.Fatalf("got success=%v %q", ok, stderr)
		}
		h.retrier.wait()
		if got := h.journal(); len(got) != 1 || got[0].State != checkpointStateCreating || got[0].CheckpointName != name || got[0].CheckpointID != "" {
			t.Fatalf("journal %+v, want the creating intent kept", got)
		}
		finds, deletes, _ := h.host.calls()
		if len(deletes) != 0 {
			t.Fatalf("deletes %v, want none", deletes)
		}
		if len(finds) < 2 {
			t.Fatalf("finds %v: the retrier did not look again", finds)
		}
	})
	t.Run("Hyper-V refused, nothing found", func(t *testing.T) {
		h := newCPHarness(t)
		h.createFn = func(hyperv.CheckpointRequest, int) (hyperv.CreatedCheckpoint, error) {
			return hyperv.CreatedCheckpoint{}, errors.New(cpRefusal)
		}
		ok, _, stderr := h.run(context.Background(), nil)
		if ok || strings.Contains(stderr, "could not be deleted") {
			t.Fatalf("got success=%v %q", ok, stderr)
		}
		h.retrier.wait()
		if got := h.journal(); len(got) != 0 {
			t.Fatalf("journal %+v, want the intent removed", got)
		}
		if finds, deletes, _ := h.host.calls(); len(finds) != 1 || len(deletes) != 0 {
			t.Fatalf("finds %v deletes %v, want one lookup and no retrier", finds, deletes)
		}
	})
}
