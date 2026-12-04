package hyperv

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

const (
	testCheckpointSnapshotID = "hyperv-app01-1764867000-a1b2c3d4"
	testCheckpointVMID       = "5f0c2a8e-3b1d-4c6e-9a7f-1e2d3c4b5a69"
	testCheckpointID         = "6a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c5d"
)

func testChecksum(seed string) string {
	sum := sha256.Sum256([]byte(seed))
	return hex.EncodeToString(sum[:])
}

func strPtr(s string) *string { return &s }

// validCheckpointManifest returns a fresh, valid manifest shaped like the
// overview's golden fixture: APP01.vhdx <- APP01_<guid>.avhdx on SCSI 0:0,
// data.vhdx on SCSI 0:1, a second base also named data.vhdx stored as
// data~3.vhdx on SCSI 0:2, and the checkpoint's vmcx, vmgs and VMRS.
func validCheckpointManifest() *CheckpointManifest {
	ts := time.Date(2025, 12, 4, 17, 30, 0, 0, time.UTC)
	avhdx := "APP01_" + strings.ToUpper(testCheckpointID) + ".avhdx"
	disks := []CheckpointDisk{
		{NodeID: "d0", ParentNodeID: strPtr("d1"), BlobSHA256: testChecksum("d0"), DiskFormat: "VHDX", DiskType: "Differencing", RestorePath: "Virtual Hard Disks/" + avhdx, VirtualSize: 64 << 30},
		{NodeID: "d1", ParentNodeID: nil, BlobSHA256: testChecksum("d1"), DiskFormat: "VHDX", DiskType: "Dynamic", RestorePath: "Virtual Hard Disks/APP01.vhdx", VirtualSize: 64 << 30},
		{NodeID: "d2", ParentNodeID: nil, BlobSHA256: testChecksum("d2"), DiskFormat: "VHDX", DiskType: "Dynamic", RestorePath: "Virtual Hard Disks/data.vhdx", VirtualSize: 128 << 30},
		{NodeID: "d3", ParentNodeID: nil, BlobSHA256: testChecksum("d3"), DiskFormat: "VHDX", DiskType: "Fixed", RestorePath: "Virtual Hard Disks/data~3.vhdx", VirtualSize: 16 << 30},
	}
	m := &CheckpointManifest{
		ID:                      testCheckpointSnapshotID,
		BackupKind:              BackupKindCheckpoint,
		CheckpointSchemaVersion: CheckpointSchemaVersion,
		VMID:                    testCheckpointVMID,
		VMName:                  "APP01",
		CheckpointID:            testCheckpointID,
		CheckpointName:          "breeze-backup-0123456789abcdef0123456789abcdef",
		CheckpointType:          "ProductionOnly",
		ConsistencyType:         "application",
		OriginalCheckpointType:  "Production",
		Generation:              2,
		ConfigurationVersion:    "10.0",
		VTPM:                    true,
		Timestamp:               ts,
		Disks:                   disks,
		Attachments: []CheckpointAttachment{
			{ControllerType: "SCSI", ControllerNumber: 0, ControllerLocation: 0, ConfigDiskPath: `D:\Hyper-V\APP01\Virtual Hard Disks\` + avhdx, LeafNodeID: "d0"},
			{ControllerType: "SCSI", ControllerNumber: 0, ControllerLocation: 1, ConfigDiskPath: `D:\Hyper-V\APP01\Virtual Hard Disks\data.vhdx`, LeafNodeID: "d2"},
			{ControllerType: "SCSI", ControllerNumber: 0, ControllerLocation: 2, ConfigDiskPath: `E:\Data\data.vhdx`, LeafNodeID: "d3"},
		},
	}
	for i, d := range disks {
		m.Files = append(m.Files, CheckpointFile{Role: RoleDisk, NodeID: d.NodeID, SourcePath: d.RestorePath, Size: int64(1000 + i), ModTime: ts, Checksum: d.BlobSHA256})
	}
	for _, c := range []struct{ role, ext string }{{RoleVMCX, ".vmcx"}, {RoleVMGS, ".vmgs"}, {RoleVMRS, ".VMRS"}} {
		m.Files = append(m.Files, CheckpointFile{Role: c.role, SourcePath: "Virtual Machines/" + strings.ToUpper(testCheckpointID) + c.ext, Size: 50, ModTime: ts, Checksum: testChecksum(c.role)})
	}
	for i := range m.Files {
		m.Files[i].BackupPath = "snapshots/" + m.ID + "/files/" + m.Files[i].SourcePath
	}
	resumCheckpointManifest(m)
	return m
}

func resumCheckpointManifest(m *CheckpointManifest) {
	m.Size = 0
	for _, f := range m.Files {
		m.Size += f.Size
	}
}

// setFileSource changes a file's sourcePath and keeps its backupPath in step,
// so only the sourcePath rule under test is violated.
func setFileSource(m *CheckpointManifest, i int, source string) {
	m.Files[i].SourcePath = source
	m.Files[i].BackupPath = "snapshots/" + m.ID + "/files/" + source
}

// setDiskPath sets a disk node's restorePath and its file's sourcePath together.
func setDiskPath(m *CheckpointManifest, node int, restorePath string) {
	m.Disks[node].RestorePath = restorePath
	setFileSource(m, node, restorePath)
}

func TestCheckpointManifest_ValidBasePasses(t *testing.T) {
	m := validCheckpointManifest()
	if len(m.Files) != 7 {
		t.Fatalf("base manifest has %d files, want 7", len(m.Files))
	}
	if err := m.Validate(m.ID); err != nil {
		t.Fatalf("valid base manifest rejected: %v", err)
	}
}

func TestCheckpointManifest_SharedFixtureValidates(t *testing.T) {
	raw, err := os.ReadFile("../../../../packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json")
	if err != nil {
		t.Fatalf("read shared fixture: %v", err)
	}
	var fixture CheckpointManifest
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("decode shared fixture: %v", err)
	}
	if err := fixture.Validate(fixture.ID); err != nil {
		t.Fatalf("shared fixture rejected: %v", err)
	}
	out, err := json.Marshal(&fixture)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	var again CheckpointManifest
	if err := json.Unmarshal(out, &again); err != nil {
		t.Fatalf("decode round trip: %v", err)
	}
	if !reflect.DeepEqual(fixture, again) {
		t.Fatalf("round trip changed the manifest:\n%+v\n%+v", fixture, again)
	}
}

func TestCheckpointManifest_JSONNames(t *testing.T) {
	out, err := json.Marshal(validCheckpointManifest())
	if err != nil {
		t.Fatal(err)
	}
	var generic map[string]any
	if err := json.Unmarshal(out, &generic); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"id", "backupKind", "checkpointSchemaVersion", "vmId", "vmName", "checkpointId", "checkpointName", "checkpointType", "consistencyType", "originalCheckpointType", "generation", "configurationVersion", "vtpm", "timestamp", "size", "disks", "attachments", "files"} {
		if _, ok := generic[k]; !ok {
			t.Errorf("top-level key %q missing from %s", k, out)
		}
	}
	if len(generic) != 18 {
		t.Errorf("top level has %d keys, want 18 (no exportRoot): %s", len(generic), out)
	}
	if generic["backupKind"] != "hyperv_checkpoint" || generic["checkpointSchemaVersion"] != float64(1) {
		t.Errorf("kind/version = %v/%v", generic["backupKind"], generic["checkpointSchemaVersion"])
	}
	disk := generic["disks"].([]any)[1].(map[string]any)
	for _, k := range []string{"nodeId", "parentNodeId", "blobSha256", "diskFormat", "diskType", "restorePath", "virtualSize"} {
		if _, ok := disk[k]; !ok {
			t.Errorf("disk key %q missing", k)
		}
	}
	if v, ok := disk["parentNodeId"]; !ok || v != nil {
		t.Errorf("base disk parentNodeId = %v (present %v), want JSON null", v, ok)
	}
	att := generic["attachments"].([]any)[0].(map[string]any)
	for _, k := range []string{"controllerType", "controllerNumber", "controllerLocation", "configDiskPath", "leafNodeId"} {
		if _, ok := att[k]; !ok {
			t.Errorf("attachment key %q missing", k)
		}
	}
	files := generic["files"].([]any)
	for _, k := range []string{"role", "nodeId", "sourcePath", "backupPath", "size", "modTime", "checksum"} {
		if _, ok := files[0].(map[string]any)[k]; !ok {
			t.Errorf("disk file key %q missing", k)
		}
	}
	if _, ok := files[4].(map[string]any)["nodeId"]; ok {
		t.Errorf("configuration file carries nodeId: %v", files[4])
	}
}

func TestCheckpointManifest_Validate(t *testing.T) {
	ckUpper := strings.ToUpper(testCheckpointID)
	cases := []struct {
		name       string
		mutate     func(m *CheckpointManifest)
		expectedID string // defaults to the manifest's own id
		want       []string
	}{
		{"id differs from expected", nil, "hyperv-other-1-deadbeef", []string{"id", testCheckpointSnapshotID, "hyperv-other-1-deadbeef"}},
		{"wrong backupKind", func(m *CheckpointManifest) { m.BackupKind = "hyperv_export" }, "", []string{"backupKind", "hyperv_export"}},
		{"wrong schema version", func(m *CheckpointManifest) { m.CheckpointSchemaVersion = 2 }, "", []string{"checkpointSchemaVersion", "2"}},
		{"vmId not a GUID", func(m *CheckpointManifest) { m.VMID = "APP01" }, "", []string{"vmId", "APP01"}},
		{"checkpointId not a GUID", func(m *CheckpointManifest) { m.CheckpointID = "not-a-guid" }, "", []string{"checkpointId", "not-a-guid"}},
		{"checkpointType Production", func(m *CheckpointManifest) { m.CheckpointType = "Production" }, "", []string{"checkpointType", "Production"}},
		{"consistencyType unknown", func(m *CheckpointManifest) { m.ConsistencyType = "file" }, "", []string{"consistencyType", "file"}},
		{"diskFormat unknown", func(m *CheckpointManifest) { m.Disks[2].DiskFormat = "VHDS" }, "", []string{"disks[2].diskFormat", "VHDS"}},
		{"diskType unknown", func(m *CheckpointManifest) { m.Disks[2].DiskType = "PassThrough" }, "", []string{"disks[2].diskType", "PassThrough"}},
		{"controllerType unknown", func(m *CheckpointManifest) { m.Attachments[1].ControllerType = "NVMe" }, "", []string{"attachments[1].controllerType", "NVMe"}},
		{"checksum uppercase", func(m *CheckpointManifest) {
			m.Files[4].Checksum = strings.ToUpper(m.Files[4].Checksum)
		}, "", []string{"files[4].checksum", strings.ToUpper(testChecksum(RoleVMCX))}},
		{"checksum missing", func(m *CheckpointManifest) { m.Files[5].Checksum = "" }, "", []string{"files[5].checksum", `""`}},
		{"blobSha256 malformed", func(m *CheckpointManifest) {
			m.Disks[2].BlobSHA256 = "abc"
			m.Files[2].Checksum = "abc"
		}, "", []string{"disks[2].blobSha256", "abc"}},
		{"checksum differs from blobSha256", func(m *CheckpointManifest) { m.Files[2].Checksum = testChecksum("other") }, "", []string{"files[2].checksum", testChecksum("other"), "blobSha256"}},
		{"size differs from sum", func(m *CheckpointManifest) { m.Size++ }, "", []string{"size", "4157", "4156"}},
		{"backupPath wrong", func(m *CheckpointManifest) {
			m.Files[2].BackupPath = "snapshots/other/files/Virtual Hard Disks/data.vhdx"
		}, "", []string{"files[2].backupPath", "snapshots/other/files/Virtual Hard Disks/data.vhdx"}},
		{"vmrs with crash consistency", func(m *CheckpointManifest) { m.ConsistencyType = "crash" }, "", []string{"vmrs file is present", `consistencyType is "crash"`}},
		{"two vmcx", func(m *CheckpointManifest) {
			m.Files[5].Role = RoleVMCX
			setFileSource(m, 5, "Virtual Machines/"+ckUpper+".vmcx")
		}, "", []string{"2 vmcx files"}},
		{"no vmcx", func(m *CheckpointManifest) {
			m.Files = append(m.Files[:4], m.Files[5:]...)
			resumCheckpointManifest(m)
		}, "", []string{"0 vmcx files"}},
		{"unknown role", func(m *CheckpointManifest) { m.Files[6].Role = "vmxml" }, "", []string{"files[6].role", "vmxml"}},
		{"config file with nodeId", func(m *CheckpointManifest) { m.Files[4].NodeID = "d0" }, "", []string{"files[4].nodeId", "d0"}},

		// Path rules.
		{"restorePath traversal", func(m *CheckpointManifest) { setDiskPath(m, 2, "Virtual Hard Disks/../x.vhdx") }, "", []string{"disks[2].restorePath", "Virtual Hard Disks/../x.vhdx"}},
		{"restorePath dot segment", func(m *CheckpointManifest) { setDiskPath(m, 2, "Virtual Hard Disks/./x.vhdx") }, "", []string{"disks[2].restorePath", "Virtual Hard Disks/./x.vhdx"}},
		{"restorePath subdirectory", func(m *CheckpointManifest) { setDiskPath(m, 2, "Virtual Hard Disks/sub/x.vhdx") }, "", []string{"disks[2].restorePath", "Virtual Hard Disks/sub/x.vhdx"}},
		{"restorePath backslash", func(m *CheckpointManifest) { setDiskPath(m, 2, `Virtual Hard Disks\x.vhdx`) }, "", []string{"disks[2].restorePath", `Virtual Hard Disks\\x.vhdx`}},
		{"restorePath drive", func(m *CheckpointManifest) { setDiskPath(m, 2, "C:/x.vhdx") }, "", []string{"disks[2].restorePath", "C:/x.vhdx"}},
		{"restorePath stream", func(m *CheckpointManifest) { setDiskPath(m, 2, "Virtual Hard Disks/x.vhdx:ads") }, "", []string{"disks[2].restorePath", "Virtual Hard Disks/x.vhdx:ads"}},
		{"restorePath device name", func(m *CheckpointManifest) { setDiskPath(m, 2, "Virtual Hard Disks/CON.vhdx") }, "", []string{"disks[2].restorePath", "Virtual Hard Disks/CON.vhdx"}},
		{"restorePath trailing dot", func(m *CheckpointManifest) { setDiskPath(m, 2, "Virtual Hard Disks/x.vhdx.") }, "", []string{"disks[2].restorePath", "Virtual Hard Disks/x.vhdx."}},
		{"restorePath wrong extension", func(m *CheckpointManifest) { setDiskPath(m, 2, "Virtual Hard Disks/x.txt") }, "", []string{"disks[2].restorePath", "Virtual Hard Disks/x.txt"}},
		{"disk sourcePath differs by one character", func(m *CheckpointManifest) { setFileSource(m, 2, "Virtual Hard Disks/Data.vhdx") }, "", []string{"files[2].sourcePath", "Virtual Hard Disks/Data.vhdx", "Virtual Hard Disks/data.vhdx"}},
		{"vmcx sourcePath other GUID", func(m *CheckpointManifest) {
			setFileSource(m, 4, "Virtual Machines/11111111-2222-4333-8444-555555555555.vmcx")
		}, "", []string{"files[4].sourcePath", "11111111-2222-4333-8444-555555555555"}},
		{"vmcx sourcePath other extension", func(m *CheckpointManifest) { setFileSource(m, 4, "Virtual Machines/"+ckUpper+".xml") }, "", []string{"files[4].sourcePath", ckUpper + ".xml"}},
		{"vmgs sourcePath in subfolder", func(m *CheckpointManifest) { setFileSource(m, 5, "Virtual Machines/x/"+ckUpper+".vmgs") }, "", []string{"files[5].sourcePath", "Virtual Machines/x/"}},
		{"sourcePaths differ only by case", func(m *CheckpointManifest) { setDiskPath(m, 3, "Virtual Hard Disks/DATA.vhdx") }, "", []string{"sourcePath", "Virtual Hard Disks/DATA.vhdx", "Virtual Hard Disks/data.vhdx"}},

		// Graph invariants.
		{"duplicate nodeId", func(m *CheckpointManifest) { m.Disks[3].NodeID = "d2"; m.Files[3].NodeID = "d2" }, "", []string{`disks[3].nodeId "d2" duplicates disks[2].nodeId`}},
		{"parent names no node", func(m *CheckpointManifest) { m.Disks[0].ParentNodeID = strPtr("d9") }, "", []string{"disks[0].parentNodeId", "d9"}},
		{"two-node cycle", func(m *CheckpointManifest) {
			m.Disks[1].ParentNodeID = strPtr("d0")
			m.Disks[1].DiskType = "Differencing"
		}, "", []string{"contains a cycle"}},
		{"leaf names no node", func(m *CheckpointManifest) { m.Attachments[1].LeafNodeID = "d9" }, "", []string{"attachments[1].leafNodeId", "d9"}},
		{"two attachments on one slot", func(m *CheckpointManifest) { m.Attachments[2].ControllerLocation = 1 }, "", []string{"attachments[2] slot SCSI 0:1 duplicates attachments[1]"}},
		{"two attachments on one leaf", func(m *CheckpointManifest) { m.Attachments[2].LeafNodeID = "d2" }, "", []string{"attachments[2].leafNodeId", "d2"}},
		{"leaf is another node's parent", func(m *CheckpointManifest) { m.Attachments[0].LeafNodeID = "d1" }, "", []string{`attachments[0].leafNodeId "d1" is another node's parent`}},
		{"node no leaf reaches", func(m *CheckpointManifest) {
			m.Disks = append(m.Disks, CheckpointDisk{NodeID: "d4", BlobSHA256: testChecksum("d4"), DiskFormat: "VHDX", DiskType: "Dynamic", RestorePath: "Virtual Hard Disks/orphan.vhdx", VirtualSize: 1 << 30})
			f := CheckpointFile{Role: RoleDisk, NodeID: "d4", SourcePath: "Virtual Hard Disks/orphan.vhdx", BackupPath: "snapshots/" + m.ID + "/files/Virtual Hard Disks/orphan.vhdx", Size: 7, ModTime: m.Timestamp, Checksum: testChecksum("d4")}
			m.Files = append(m.Files, f)
			resumCheckpointManifest(m)
		}, "", []string{`disks[4].nodeId "d4" is not reachable`}},
		{"node without a disk file", func(m *CheckpointManifest) {
			m.Files = append(m.Files[:2], m.Files[3:]...)
			resumCheckpointManifest(m)
		}, "", []string{`disks[2].nodeId "d2" has 0 disk files`}},
		{"node with two disk files", func(m *CheckpointManifest) {
			f := m.Files[2]
			f.SourcePath = "Virtual Hard Disks/copy.vhdx"
			f.BackupPath = "snapshots/" + m.ID + "/files/" + f.SourcePath
			m.Files = append(m.Files, f)
			resumCheckpointManifest(m)
		}, "", []string{`disks[2].nodeId "d2" has 2 disk files`}},
		{"disk file names no node", func(m *CheckpointManifest) { m.Files[3].NodeID = "d9" }, "", []string{"files[3].nodeId", "d9"}},
		{"base disk typed Differencing", func(m *CheckpointManifest) { m.Disks[2].DiskType = "Differencing" }, "", []string{`disks[2].diskType "Differencing" has no parentNodeId`}},
		{"no disks", func(m *CheckpointManifest) {
			m.Disks = nil
			m.Attachments = nil
			m.Files = m.Files[4:]
			resumCheckpointManifest(m)
		}, "", []string{"disks: 0 nodes", "attachments: 0 drives"}},
		{"restorePath empty stem", func(m *CheckpointManifest) { setDiskPath(m, 2, "Virtual Hard Disks/.vhdx") }, "", []string{"disks[2].restorePath", "Virtual Hard Disks/.vhdx"}},
		{"differencing disk without parent", func(m *CheckpointManifest) { m.Disks[0].ParentNodeID = nil }, "", []string{`disks[0].diskType "Differencing" has no parentNodeId`}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := validCheckpointManifest()
			if tc.mutate != nil {
				tc.mutate(m)
			}
			expected := tc.expectedID
			if expected == "" {
				expected = m.ID
			}
			err := m.Validate(expected)
			if err == nil {
				t.Fatalf("Validate accepted the mutated manifest")
			}
			for _, w := range tc.want {
				if !strings.Contains(err.Error(), w) {
					t.Errorf("error does not mention %q:\n%v", w, err)
				}
			}
		})
	}
}

func TestCheckpointManifest_ValidateJoinsEveryError(t *testing.T) {
	m := validCheckpointManifest()
	m.VMID = "bad-vm"
	m.CheckpointType = "Standardish"
	err := m.Validate(m.ID)
	if err == nil {
		t.Fatal("Validate accepted two violations")
	}
	for _, w := range []string{"bad-vm", "Standardish"} {
		if !strings.Contains(err.Error(), w) {
			t.Errorf("joined error misses %q: %v", w, err)
		}
	}
}

func TestCheckpointManifest_CrashWithoutVMRSPasses(t *testing.T) {
	m := validCheckpointManifest()
	m.CheckpointType = "Standard"
	m.ConsistencyType = "crash"
	m.Files = m.Files[:6]
	resumCheckpointManifest(m)
	if err := m.Validate(m.ID); err != nil {
		t.Fatalf("crash-consistent manifest without vmrs rejected: %v", err)
	}
}

func TestValidDiskFileName(t *testing.T) {
	ok := []string{
		"APP01.vhdx",
		"APP01_6A1B2C3D-4E5F-4A7B-8C9D-0E1F2A3B4C5D.avhdx",
		"data~2.vhdx",
		"old.VHD",
		"snap.AVHD",
		strings.Repeat("a", 250) + ".vhdx",
	}
	for _, name := range ok {
		if err := ValidDiskFileName(name); err != nil {
			t.Errorf("ValidDiskFileName(%q) = %v, want nil", name, err)
		}
	}
	bad := []string{
		"",
		".",
		"..",
		"../x.vhdx",
		"./x.vhdx",
		"a/b.vhdx",
		`a\b.vhdx`,
		"C:x.vhdx",
		"x.vhdx:ads",
		"CON.vhdx",
		"lpt1.vhdx",
		"x.vhdx.",
		"x.vhdx ",
		"x.txt",
		"vhdx",
		".vhdx",
		".AVHDX",
		strings.Repeat("a", 251) + ".vhdx",
		"bad\x01.vhdx",
		"bad\x7f.vhdx",
		"wild*.vhdx",
		"q?.vhdx",
		"bad\xff.vhdx",
	}
	for _, name := range bad {
		err := ValidDiskFileName(name)
		if err == nil {
			t.Errorf("ValidDiskFileName(%q) = nil, want an error", name)
			continue
		}
		if !strings.Contains(err.Error(), fmt.Sprintf("%q", name)) {
			t.Errorf("ValidDiskFileName(%q) error does not name the value: %v", name, err)
		}
	}
}

func TestAssignRestorePaths_RenamesCaseInsensitiveCollisions(t *testing.T) {
	disks := []CheckpointDisk{{NodeID: "d0"}, {NodeID: "d1"}, {NodeID: "d2"}}
	got := AssignRestorePaths(disks, []string{"APP01.vhdx", "data.vhdx", "DATA.vhdx"})
	want := []string{"Virtual Hard Disks/APP01.vhdx", "Virtual Hard Disks/data.vhdx", "Virtual Hard Disks/DATA~2.vhdx"}
	for i := range want {
		if got[i].RestorePath != want[i] {
			t.Errorf("disk %d restorePath = %q, want %q", i, got[i].RestorePath, want[i])
		}
	}
	if disks[2].RestorePath != "" {
		t.Errorf("AssignRestorePaths modified its input: %q", disks[2].RestorePath)
	}
}

func TestAssignRestorePaths_RenamedNameNeverCollidesWithALaterName(t *testing.T) {
	disks := []CheckpointDisk{{NodeID: "d0"}, {NodeID: "d1"}, {NodeID: "d2"}}
	got := AssignRestorePaths(disks, []string{"a.vhdx", "A.vhdx", "a~1.vhdx"})
	seen := map[string]bool{}
	for i, d := range got {
		key := strings.ToLower(d.RestorePath)
		if seen[key] {
			t.Fatalf("disk %d restorePath %q collides: %+v", i, d.RestorePath, got)
		}
		seen[key] = true
		if err := ValidDiskFileName(strings.TrimPrefix(d.RestorePath, "Virtual Hard Disks/")); err != nil {
			t.Errorf("disk %d restorePath %q invalid: %v", i, d.RestorePath, err)
		}
	}
	if got[1].RestorePath != "Virtual Hard Disks/A~1.vhdx" {
		t.Errorf("disk 1 restorePath = %q, want the node-index rename", got[1].RestorePath)
	}
}
