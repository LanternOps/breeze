package main

// The upload set and manifest v1 of a Hyper-V checkpoint backup, built from
// what captureCheckpoint read off the checkpoint object (never the live VM).

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// hypervCheckpointLongChainWarn: a drive whose chain has more files than this
// gets a warning (each user checkpoint adds one).
const hypervCheckpointLongChainWarn = 5

// checkpointUploadFile is one file of the upload set: where it is read from,
// where it is stored, and (once known) its baseline and upload digest.
type checkpointUploadFile struct {
	Role       string
	NodeID     string // disks only
	LocalPath  string
	SourcePath string
	BackupPath string
	Baseline   backup.SourceBaseline
	Digest     providers.UploadDigest
}

// checkpointUploadPlan is a checkpoint's disk graph and its upload set:
// configuration files first, then every disk node base to leaf.
type checkpointUploadPlan struct {
	Disks       []hyperv.CheckpointDisk
	Attachments []hyperv.CheckpointAttachment
	Files       []checkpointUploadFile
}

// checkpointConfigRoles maps a configuration file's lowercase extension to
// its manifest role and the extension its sourcePath carries.
var checkpointConfigRoles = map[string]struct{ role, ext string }{
	".vmcx": {hyperv.RoleVMCX, ".vmcx"},
	".vmgs": {hyperv.RoleVMGS, ".vmgs"},
	".vmrs": {hyperv.RoleVMRS, ".VMRS"},
}

// windowsBaseName is the last element of a Windows (or slash) path.
func windowsBaseName(p string) string {
	return p[strings.LastIndexAny(p, `\/`)+1:]
}

// windowsFileExt is the extension of a Windows (or slash) path's last element.
func windowsFileExt(p string) string {
	base := windowsBaseName(p)
	if i := strings.LastIndex(base, "."); i >= 0 {
		return base[i:]
	}
	return ""
}

// checkpointCapturedCheckpointDiskFormat is the job's failure (VM name, file
// name) when the capture holds a checkpoint disk file. It is customer-facing
// copy made of whole sentences, hence a format constant.
const checkpointCapturedCheckpointDiskFormat = "hyperv_checkpoint_unsupported: the backup checkpoint of VM %q includes the checkpoint disk file %q: a checkpoint was created for this VM after the backup checked it. A snapshot of it could not be restored, so nothing was uploaded. Delete the VM's checkpoints and run the backup again, or back it up with the export method."

// checkpointCopyError is an error whose text is exactly customer-facing copy
// (whole sentences, so it ends with a period).
type checkpointCopyError string

func (e checkpointCopyError) Error() string { return string(e) }

func checkpointBackupPath(snapshotID, sourcePath string) string {
	return "snapshots/" + snapshotID + "/files/" + sourcePath
}

// buildCheckpointUploadPlan turns the capture into the disk graph and upload
// set. Disk nodes are numbered d0, d1, … in capture order, each drive's chain
// walked base to leaf, a file reached twice (paths compared
// case-insensitively, e.g. a base two drives share) kept once. Every disk
// file name must pass hyperv.ValidDiskFileName (checked here, before any
// upload); restore paths follow hyperv.AssignRestorePaths. crash leaves the
// checkpoint's saved memory (.VMRS) out. It returns a warning per drive whose
// chain is longer than hypervCheckpointLongChainWarn.
func buildCheckpointUploadPlan(vmName, snapshotID, checkpointID string, c hyperv.CapturedCheckpoint, crash bool) (checkpointUploadPlan, []string, error) {
	var (
		plan     checkpointUploadPlan
		names    []string
		locals   []string
		warnings []string
	)
	index := map[string]int{} // lowercase path → node index
	for _, a := range c.Attachments {
		chain := c.Chains[a.Path]
		if len(chain) == 0 {
			return plan, nil, fmt.Errorf("the backup checkpoint of VM %q reported no virtual disk chain for its drive at %s %d:%d", vmName, a.ControllerType, a.ControllerNumber, a.ControllerLocation)
		}
		if len(chain) > hypervCheckpointLongChainWarn {
			warnings = append(warnings, fmt.Sprintf("the disk at %s %d:%d of VM %q has a chain of %d virtual disk files; a long chain of checkpoints slows the VM and makes its backups and restores larger. Delete the checkpoints you no longer need.",
				a.ControllerType, a.ControllerNumber, a.ControllerLocation, vmName, len(chain)))
		}
		var parent *string
		for _, v := range slices.Backward(chain) { // base to leaf
			key := strings.ToLower(v.Path)
			if n, seen := index[key]; seen {
				if !sameNodeRef(plan.Disks[n].ParentNodeID, parent) {
					return plan, nil, fmt.Errorf("the backup checkpoint of VM %q reports two different parents for the virtual disk %s", vmName, v.Path)
				}
				id := plan.Disks[n].NodeID
				parent = &id
				continue
			}
			name := windowsBaseName(v.Path)
			if err := hyperv.ValidDiskFileName(name); err != nil {
				return plan, nil, fmt.Errorf("the backup checkpoint of VM %q includes a virtual disk file whose name cannot be stored, so nothing was uploaded: %w", vmName, err)
			}
			// The probe refused a VM with checkpoints, but one can appear
			// before the backup's own: its configuration then names a parent
			// checkpoint the restore cannot recreate (W06 lab).
			if hyperv.IsCheckpointDiskName(name) {
				return plan, nil, checkpointCopyError(fmt.Sprintf(checkpointCapturedCheckpointDiskFormat, vmName, name))
			}
			id := fmt.Sprintf("d%d", len(plan.Disks))
			plan.Disks = append(plan.Disks, hyperv.CheckpointDisk{
				NodeID: id, ParentNodeID: parent, DiskFormat: v.VHDFormat, DiskType: v.VHDType, VirtualSize: v.Size,
			})
			names = append(names, name)
			locals = append(locals, v.Path)
			index[key] = len(plan.Disks) - 1
			parent = &id
		}
	}
	plan.Disks = hyperv.AssignRestorePaths(plan.Disks, names)
	for _, a := range c.Attachments {
		plan.Attachments = append(plan.Attachments, hyperv.CheckpointAttachment{
			ControllerType: a.ControllerType, ControllerNumber: a.ControllerNumber, ControllerLocation: a.ControllerLocation,
			ConfigDiskPath: a.Path, LeafNodeID: plan.Disks[index[strings.ToLower(a.Path)]].NodeID,
		})
	}

	for _, f := range c.ConfigFiles {
		r, ok := checkpointConfigRoles[strings.ToLower(windowsFileExt(f))]
		if !ok {
			return plan, nil, fmt.Errorf("the backup checkpoint of VM %q reported an unexpected configuration file %s", vmName, f)
		}
		if r.role == hyperv.RoleVMRS && crash {
			continue // a crash-consistent backup never stores saved memory
		}
		src := "Virtual Machines/" + checkpointID + r.ext
		plan.Files = append(plan.Files, checkpointUploadFile{Role: r.role, LocalPath: f, SourcePath: src, BackupPath: checkpointBackupPath(snapshotID, src)})
	}
	for i, d := range plan.Disks {
		plan.Files = append(plan.Files, checkpointUploadFile{
			Role: hyperv.RoleDisk, NodeID: d.NodeID, LocalPath: locals[i],
			SourcePath: d.RestorePath, BackupPath: checkpointBackupPath(snapshotID, d.RestorePath),
		})
	}
	return plan, warnings, nil
}

func sameNodeRef(a, b *string) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

// checkpointPlaceholderSHA stands in for checksums in the manifest checked
// before the upload, so a graph or path problem fails before any byte moves.
var checkpointPlaceholderSHA = strings.Repeat("0", 64)

// manifest assembles manifest v1 from header (top-level fields) and the
// plan. With placeholder set every checksum is checkpointPlaceholderSHA (the
// pre-upload check); otherwise each file's checksum and size are its upload
// digest, its modTime the baseline's, and each disk's blobSha256 its file's
// checksum.
func (pl checkpointUploadPlan) manifest(header hyperv.CheckpointManifest, placeholder bool) hyperv.CheckpointManifest {
	m := header
	m.Disks = append([]hyperv.CheckpointDisk(nil), pl.Disks...)
	m.Attachments = append([]hyperv.CheckpointAttachment(nil), pl.Attachments...)
	m.Files = make([]hyperv.CheckpointFile, 0, len(pl.Files))
	blob := make(map[string]string, len(pl.Disks))
	var size int64
	for _, f := range pl.Files {
		sum, n, mod := f.Digest.SHA256, f.Digest.Size, f.Baseline.ModTime.UTC()
		if placeholder {
			sum, n, mod = checkpointPlaceholderSHA, 0, time.Time{}
		}
		m.Files = append(m.Files, hyperv.CheckpointFile{
			Role: f.Role, NodeID: f.NodeID, SourcePath: f.SourcePath, BackupPath: f.BackupPath,
			Size: n, ModTime: mod, Checksum: sum,
		})
		size += n
		if f.Role == hyperv.RoleDisk {
			blob[f.NodeID] = sum
		}
	}
	for i := range m.Disks {
		m.Disks[i].BlobSHA256 = blob[m.Disks[i].NodeID]
	}
	m.Size = size
	return m
}
