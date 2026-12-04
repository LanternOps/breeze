package hyperv

// Manifest v1 of a checkpoint-based Hyper-V backup (backupKind
// "hyperv_checkpoint"). The contract is the overview's "Shared contract" →
// "Manifest v1" (docs/superpowers/plans/backup/2026-12-04-hyperv-checkpoint-
// backup-overview.md); its TypeScript twin is hypervCheckpointGraphErrors in
// @breeze/shared, and both must accept the golden fixture
// packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json.
//
// Validate is the gate restore runs before any download, mkdir or script, and
// the backup runs before it publishes: every path in a manifest is checked
// here, so later code may treat restorePath and sourcePath as trusted
// relative names.

import (
	"errors"
	"fmt"
	"path"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/breeze-rmm/agent/internal/securefs"
)

const (
	// BackupKindCheckpoint is the manifest's backupKind.
	BackupKindCheckpoint = "hyperv_checkpoint"
	// CheckpointSchemaVersion is the manifest's checkpointSchemaVersion.
	CheckpointSchemaVersion = 1
)

// File roles in CheckpointManifest.Files.
const (
	RoleDisk = "disk"
	RoleVMCX = "vmcx"
	RoleVMGS = "vmgs"
	RoleVMRS = "vmrs"
)

// checkpointDiskDir is the folder every disk node's restorePath sits in.
const checkpointDiskDir = "Virtual Hard Disks/"

// checkpointConfigDir is the folder of the checkpoint's configuration files.
const checkpointConfigDir = "Virtual Machines/"

// CheckpointManifest is manifest v1 of a checkpoint-based Hyper-V backup.
type CheckpointManifest struct {
	ID                      string                 `json:"id"`
	BackupKind              string                 `json:"backupKind"`
	CheckpointSchemaVersion int                    `json:"checkpointSchemaVersion"`
	VMID                    string                 `json:"vmId"`
	VMName                  string                 `json:"vmName"`
	CheckpointID            string                 `json:"checkpointId"`
	CheckpointName          string                 `json:"checkpointName"`
	CheckpointType          string                 `json:"checkpointType"`
	ConsistencyType         string                 `json:"consistencyType"`
	OriginalCheckpointType  string                 `json:"originalCheckpointType"`
	Generation              int                    `json:"generation"`
	ConfigurationVersion    string                 `json:"configurationVersion"`
	VTPM                    bool                   `json:"vtpm"`
	Timestamp               time.Time              `json:"timestamp"`
	Size                    int64                  `json:"size"`
	Disks                   []CheckpointDisk       `json:"disks"`
	Attachments             []CheckpointAttachment `json:"attachments"`
	Files                   []CheckpointFile       `json:"files"`
}

// CheckpointDisk is one distinct virtual disk file of the checkpoint's chains.
// ParentNodeID is nil (JSON null) for a base disk.
type CheckpointDisk struct {
	NodeID       string  `json:"nodeId"`
	ParentNodeID *string `json:"parentNodeId"`
	BlobSHA256   string  `json:"blobSha256"`
	DiskFormat   string  `json:"diskFormat"`
	DiskType     string  `json:"diskType"`
	RestorePath  string  `json:"restorePath"`
	VirtualSize  int64   `json:"virtualSize"`
}

// CheckpointAttachment is one hard disk drive of the checkpoint. ConfigDiskPath
// is informational only: it is never passed to the filesystem or PowerShell.
type CheckpointAttachment struct {
	ControllerType     string `json:"controllerType"`
	ControllerNumber   int    `json:"controllerNumber"`
	ControllerLocation int    `json:"controllerLocation"`
	ConfigDiskPath     string `json:"configDiskPath"`
	LeafNodeID         string `json:"leafNodeId"`
}

// CheckpointFile is one uploaded file. NodeID is set for role "disk" only.
// Checksum is the lowercase SHA-256 of the bytes the upload sent.
type CheckpointFile struct {
	Role       string    `json:"role"`
	NodeID     string    `json:"nodeId,omitempty"`
	SourcePath string    `json:"sourcePath"`
	BackupPath string    `json:"backupPath"`
	Size       int64     `json:"size"`
	ModTime    time.Time `json:"modTime"`
	Checksum   string    `json:"checksum"`
}

var (
	checkpointTypes       = []string{"ProductionOnly", "Standard"}
	checkpointConsistency = []string{"application", "crash"}
	checkpointDiskFormats = []string{"VHDX", "VHD"}
	checkpointDiskTypes   = []string{"Fixed", "Dynamic", "Differencing"}
	checkpointControllers = []string{"SCSI", "IDE"}
	checkpointDiskExts    = []string{".vhdx", ".vhd", ".avhdx", ".avhd"}
	checkpointConfigExts  = map[string]string{RoleVMCX: ".vmcx", RoleVMGS: ".vmgs", RoleVMRS: ".VMRS"}
	sha256HexPattern      = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

func oneOf(v string, allowed []string) bool {
	for _, a := range allowed {
		if v == a {
			return true
		}
	}
	return false
}

// foldPath is the case-insensitive comparison key for a relative path.
func foldPath(p string) string { return strings.ToLower(p) }

// ValidDiskFileName reports whether name is a disk file name the manifest may
// carry: exactly one Windows name component of 1 to 255 bytes with no '/', '\',
// ':' or control character, not "." or "..", no trailing dot or space, not a
// reserved device name, and a .vhdx, .vhd, .avhdx or .avhd extension
// (case-insensitive). The Windows wildcard and reserved characters
// < > " | ? * are refused too: NTFS cannot hold them, so a name carrying one
// did not come from a real disk, and PowerShell would treat ? and * as
// wildcards.
func ValidDiskFileName(name string) error {
	switch {
	case len(name) == 0 || len(name) > 255:
		return fmt.Errorf("disk file name %q: length %d bytes, want 1 to 255", name, len(name))
	case name == "." || name == "..":
		return fmt.Errorf("disk file name %q is a traversal marker", name)
	case !utf8.ValidString(name):
		return fmt.Errorf("disk file name %q is not valid UTF-8", name)
	}
	for _, r := range name {
		if r == '/' || r == '\\' || r == ':' {
			return fmt.Errorf("disk file name %q contains the separator %q", name, r)
		}
		if unicode.IsControl(r) {
			return fmt.Errorf("disk file name %q contains a control character", name)
		}
		if strings.ContainsRune(`<>"|?*`, r) {
			return fmt.Errorf("disk file name %q contains the reserved character %q", name, r)
		}
	}
	// One component, so this applies the trailing dot/space and device-name
	// rules of securefs (the rule restore placement already enforces).
	if err := securefs.ValidateWindowsComponents(name); err != nil {
		return fmt.Errorf("disk file name %q: %w", name, err)
	}
	if ext := path.Ext(name); !oneOf(strings.ToLower(ext), checkpointDiskExts) || len(ext) == len(name) {
		return fmt.Errorf("disk file name %q: want a name followed by a .vhdx, .vhd, .avhdx or .avhd extension", name)
	}
	return nil
}

// AssignRestorePaths returns a copy of disks with RestorePath set to
// "Virtual Hard Disks/<name>", names[i] being disk i's file name. When a name
// equals an earlier one case-insensitively, the later disk becomes
// "<stem>~<i><ext>" (i = its node index). In the rare case that rename is
// itself taken (an original name already spelled that way), a further
// "~<k>" is appended, k counting up from len(disks), until the name is free,
// so the result never holds two paths that collide case-insensitively.
// Disks beyond len(names) are returned unchanged. Names are not validated
// here; Validate checks the result.
func AssignRestorePaths(disks []CheckpointDisk, names []string) []CheckpointDisk {
	out := append([]CheckpointDisk(nil), disks...)
	used := make(map[string]bool, len(names))
	for i := range out {
		if i >= len(names) {
			break
		}
		name := names[i]
		if used[foldPath(name)] {
			ext := path.Ext(name)
			stem := strings.TrimSuffix(name, ext)
			candidate := fmt.Sprintf("%s~%d%s", stem, i, ext)
			for k := len(disks); used[foldPath(candidate)]; k++ {
				candidate = fmt.Sprintf("%s~%d~%d%s", stem, i, k, ext)
			}
			name = candidate
		}
		used[foldPath(name)] = true
		out[i].RestorePath = checkpointDiskDir + name
	}
	return out
}

// validSnapshotIDComponent reports whether id is safe as one storage key
// component (backupPath is built from it).
func validSnapshotIDComponent(id string) bool {
	if id == "" || id == "." || id == ".." || !utf8.ValidString(id) {
		return false
	}
	for _, r := range id {
		if r == '/' || r == '\\' || unicode.IsControl(r) {
			return false
		}
	}
	return true
}

// Validate checks every field rule, path rule and graph invariant of manifest
// v1. expectedID is the snapshot id the caller asked for (restore) or chose
// (backup); m.ID must equal it. All violations are returned, joined; each
// names the field and the offending value.
func (m *CheckpointManifest) Validate(expectedID string) error {
	var errs []error
	add := func(format string, args ...any) { errs = append(errs, fmt.Errorf(format, args...)) }

	// Top level.
	if m.ID != expectedID {
		add("id %q does not equal the expected snapshot id %q", m.ID, expectedID)
	}
	if !validSnapshotIDComponent(m.ID) {
		add("id %q is not a single storage key component", m.ID)
	}
	if m.BackupKind != BackupKindCheckpoint {
		add("backupKind %q, want %q", m.BackupKind, BackupKindCheckpoint)
	}
	if m.CheckpointSchemaVersion != CheckpointSchemaVersion {
		add("checkpointSchemaVersion %d, want %d", m.CheckpointSchemaVersion, CheckpointSchemaVersion)
	}
	if !validVMID(m.VMID) {
		add("vmId %q is not a GUID", m.VMID)
	}
	if strings.TrimSpace(m.VMName) == "" {
		add("vmName %q is empty", m.VMName)
	}
	if !validVMID(m.CheckpointID) {
		add("checkpointId %q is not a GUID", m.CheckpointID)
	}
	if strings.TrimSpace(m.CheckpointName) == "" {
		add("checkpointName %q is empty", m.CheckpointName)
	}
	if !oneOf(m.CheckpointType, checkpointTypes) {
		add("checkpointType %q, want one of %v", m.CheckpointType, checkpointTypes)
	}
	if !oneOf(m.ConsistencyType, checkpointConsistency) {
		add("consistencyType %q, want one of %v", m.ConsistencyType, checkpointConsistency)
	}
	if m.Generation != 1 && m.Generation != 2 {
		add("generation %d, want 1 or 2", m.Generation)
	}
	if m.Timestamp.IsZero() {
		add("timestamp is missing")
	}
	if len(m.Disks) == 0 {
		add("disks: 0 nodes, want at least 1")
	}
	if len(m.Attachments) == 0 {
		add("attachments: 0 drives, want at least 1")
	}

	errs = append(errs, m.validateDisks()...)
	errs = append(errs, m.validateAttachmentsAndGraph()...)
	errs = append(errs, m.validateFiles()...)
	return errors.Join(errs...)
}

// validateDisks checks each node's own fields and path.
func (m *CheckpointManifest) validateDisks() []error {
	var errs []error
	add := func(format string, args ...any) { errs = append(errs, fmt.Errorf(format, args...)) }
	for i, d := range m.Disks {
		if d.NodeID == "" {
			add("disks[%d].nodeId %q is empty", i, d.NodeID)
		}
		if !sha256HexPattern.MatchString(d.BlobSHA256) {
			add("disks[%d].blobSha256 %q is not a lowercase 64-hex SHA-256", i, d.BlobSHA256)
		}
		if !oneOf(d.DiskFormat, checkpointDiskFormats) {
			add("disks[%d].diskFormat %q, want one of %v", i, d.DiskFormat, checkpointDiskFormats)
		}
		if !oneOf(d.DiskType, checkpointDiskTypes) {
			add("disks[%d].diskType %q, want one of %v", i, d.DiskType, checkpointDiskTypes)
		}
		if d.DiskType == "Differencing" && d.ParentNodeID == nil {
			add("disks[%d].diskType %q has no parentNodeId", i, d.DiskType)
		}
		if d.DiskType != "Differencing" && d.ParentNodeID != nil {
			add("disks[%d].diskType %q has parentNodeId %q; only a Differencing disk has a parent", i, d.DiskType, *d.ParentNodeID)
		}
		if d.VirtualSize < 0 {
			add("disks[%d].virtualSize %d is negative", i, d.VirtualSize)
		}
		name, ok := strings.CutPrefix(d.RestorePath, checkpointDiskDir)
		if !ok {
			add("disks[%d].restorePath %q is not under %q", i, d.RestorePath, checkpointDiskDir)
		} else if err := ValidDiskFileName(name); err != nil {
			add("disks[%d].restorePath %q: %v", i, d.RestorePath, err)
		}
	}
	return errs
}

// validateAttachmentsAndGraph checks attachments and the disk graph.
func (m *CheckpointManifest) validateAttachmentsAndGraph() []error {
	var errs []error
	add := func(format string, args ...any) { errs = append(errs, fmt.Errorf(format, args...)) }

	index := make(map[string]int, len(m.Disks)) // nodeId → first disk index
	for i, d := range m.Disks {
		if j, dup := index[d.NodeID]; dup {
			add("disks[%d].nodeId %q duplicates disks[%d].nodeId", i, d.NodeID, j)
			continue
		}
		index[d.NodeID] = i
	}
	parents := make(map[string]bool, len(m.Disks))
	for i, d := range m.Disks {
		if d.ParentNodeID == nil {
			continue
		}
		parents[*d.ParentNodeID] = true
		if _, ok := index[*d.ParentNodeID]; !ok {
			add("disks[%d].parentNodeId %q names no node", i, *d.ParentNodeID)
		}
	}

	// No cycle: each node has at most one parent, so follow each chain and
	// stop at a node already proven acyclic (done) or one seen on this walk.
	const (
		unseen = iota
		onPath
		done
	)
	state := make([]int, len(m.Disks))
	for start := range m.Disks {
		var walk []int
		for cur := start; state[cur] != done; {
			if state[cur] == onPath {
				add("disks: parent chain of node %q contains a cycle through node %q", m.Disks[start].NodeID, m.Disks[cur].NodeID)
				break
			}
			state[cur] = onPath
			walk = append(walk, cur)
			p := m.Disks[cur].ParentNodeID
			if p == nil {
				break
			}
			next, ok := index[*p]
			if !ok {
				break
			}
			cur = next
		}
		for _, w := range walk {
			state[w] = done
		}
	}

	type slot struct {
		kind     string
		num, loc int
	}
	slots := make(map[slot]int, len(m.Attachments))
	leaves := make(map[string]int, len(m.Attachments))
	reached := make([]bool, len(m.Disks))
	for i, a := range m.Attachments {
		if !oneOf(a.ControllerType, checkpointControllers) {
			add("attachments[%d].controllerType %q, want one of %v", i, a.ControllerType, checkpointControllers)
		}
		if a.ControllerNumber < 0 || a.ControllerLocation < 0 {
			add("attachments[%d] slot %s %d:%d is negative", i, a.ControllerType, a.ControllerNumber, a.ControllerLocation)
		}
		s := slot{a.ControllerType, a.ControllerNumber, a.ControllerLocation}
		if j, dup := slots[s]; dup {
			add("attachments[%d] slot %s %d:%d duplicates attachments[%d]", i, a.ControllerType, a.ControllerNumber, a.ControllerLocation, j)
		} else {
			slots[s] = i
		}
		if j, dup := leaves[a.LeafNodeID]; dup {
			add("attachments[%d].leafNodeId %q duplicates attachments[%d].leafNodeId", i, a.LeafNodeID, j)
		} else {
			leaves[a.LeafNodeID] = i
		}
		leaf, ok := index[a.LeafNodeID]
		if !ok {
			add("attachments[%d].leafNodeId %q names no node", i, a.LeafNodeID)
			continue
		}
		if parents[a.LeafNodeID] {
			add("attachments[%d].leafNodeId %q is another node's parent", i, a.LeafNodeID)
		}
		// Mark the chain reachable; bounded so a cycle cannot loop forever.
		for cur, steps := leaf, 0; ok && !reached[cur] && steps <= len(m.Disks); steps++ {
			reached[cur] = true
			p := m.Disks[cur].ParentNodeID
			if p == nil {
				break
			}
			cur, ok = index[*p]
		}
	}
	for i, d := range m.Disks {
		if first, ok := index[d.NodeID]; ok && first == i && !reached[i] {
			add("disks[%d].nodeId %q is not reachable from any attachment leaf", i, d.NodeID)
		}
	}
	return errs
}

// validateFiles checks files[]: roles, paths, checksums, the one-disk-file-
// per-node rule, configuration file counts and the size sum.
func (m *CheckpointManifest) validateFiles() []error {
	var errs []error
	add := func(format string, args ...any) { errs = append(errs, fmt.Errorf(format, args...)) }

	nodes := make(map[string]int, len(m.Disks))
	for i, d := range m.Disks {
		if _, dup := nodes[d.NodeID]; !dup {
			nodes[d.NodeID] = i
		}
	}
	diskFiles := make(map[string]int, len(m.Disks))
	roleCount := map[string]int{}
	sources := make(map[string]int, len(m.Files))
	var sum int64
	for i, f := range m.Files {
		sum += f.Size
		if f.Size < 0 {
			add("files[%d].size %d is negative", i, f.Size)
		}
		if !sha256HexPattern.MatchString(f.Checksum) {
			add("files[%d].checksum %q is not a lowercase 64-hex SHA-256", i, f.Checksum)
		}
		if want := "snapshots/" + m.ID + "/files/" + f.SourcePath; f.BackupPath != want {
			add("files[%d].backupPath %q, want %q", i, f.BackupPath, want)
		}
		key := foldPath(f.SourcePath)
		if j, dup := sources[key]; dup {
			add("files[%d].sourcePath %q duplicates files[%d].sourcePath %q (case-insensitive)", i, f.SourcePath, j, m.Files[j].SourcePath)
		} else {
			sources[key] = i
		}
		roleCount[f.Role]++

		switch f.Role {
		case RoleDisk:
			n, ok := nodes[f.NodeID]
			if !ok {
				add("files[%d].nodeId %q names no disk node", i, f.NodeID)
				continue
			}
			diskFiles[f.NodeID]++
			d := m.Disks[n]
			if f.SourcePath != d.RestorePath {
				add("files[%d].sourcePath %q does not equal disks[%d].restorePath %q", i, f.SourcePath, n, d.RestorePath)
			}
			if f.Checksum != d.BlobSHA256 {
				add("files[%d].checksum %q does not equal disks[%d].blobSha256 %q", i, f.Checksum, n, d.BlobSHA256)
			}
		case RoleVMCX, RoleVMGS, RoleVMRS:
			if f.NodeID != "" {
				add("files[%d].nodeId %q is set on a %s file", i, f.NodeID, f.Role)
			}
			want := checkpointConfigDir + m.CheckpointID + checkpointConfigExts[f.Role]
			if !strings.EqualFold(f.SourcePath, want) {
				add("files[%d].sourcePath %q, want %q (case-insensitive)", i, f.SourcePath, want)
			}
		default:
			add("files[%d].role %q, want one of disk, vmcx, vmgs, vmrs", i, f.Role)
		}
	}
	for i, d := range m.Disks {
		if first, ok := nodes[d.NodeID]; ok && first == i && diskFiles[d.NodeID] != 1 {
			add("disks[%d].nodeId %q has %d disk files, want exactly one", i, d.NodeID, diskFiles[d.NodeID])
		}
	}
	if n := roleCount[RoleVMCX]; n != 1 {
		add("files: %d vmcx files, want exactly 1", n)
	}
	if n := roleCount[RoleVMGS]; n > 1 {
		add("files: %d vmgs files, want at most 1", n)
	}
	if n := roleCount[RoleVMRS]; n > 1 {
		add("files: %d vmrs files, want at most 1", n)
	}
	if roleCount[RoleVMRS] > 0 && m.ConsistencyType == "crash" {
		add("files: a vmrs file is present but consistencyType is %q", m.ConsistencyType)
	}
	if m.Size != sum {
		add("size %d does not equal the sum of files[].size %d", m.Size, sum)
	}
	return errs
}
