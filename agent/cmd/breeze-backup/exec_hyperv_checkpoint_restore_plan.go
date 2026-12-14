package main

// Layout, preflight and verified download of a hyperv_checkpoint restore
// (#13125 W06). Every path is built from a manifest that already passed
// hyperv.CheckpointManifest.Validate and checkpointNotRestorable.
//
// Layout (W06 lab, Step 0 and the differencing-disk check):
//
//	<root>\<dirName>\Parents\<name>          every ancestor disk (written once, final)
//	<root>\<dirName>\Virtual Hard Disks\     Import-VM -Copy copies each leaf here
//	<staging>\vm\Virtual Hard Disks\<name>   attachment leaves
//	<staging>\vm\Virtual Machines\<name>     the checkpoint's configuration
//
// Ancestors live in a sibling folder: with them in <dest>\Virtual Hard Disks
// Compare-VM -Copy refuses ("already exists"). Nothing is moved after the
// import, so no registered VM depends on staging once its chains verify.

import (
	"context"
	"fmt"
	"path"
	"path/filepath"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// Folder names of the restore layout.
const (
	checkpointRestoreParentsDir = "Parents"
	checkpointRestoreVHDDir     = "Virtual Hard Disks"
	checkpointRestoreConfigDir  = "Virtual Machines"
	checkpointRestoreStagingVM  = "vm"
)

// checkpointRestorePlan is where every file of one checkpoint restore goes.
type checkpointRestorePlan struct {
	// Dest is the new VM's own folder; VHDDest and ParentsDir sit in it.
	Dest, VHDDest, ParentsDir string
	// StagingVHD and StagingConfig sit in the restore's staging folder.
	StagingVHD, StagingConfig string
	// Ancestors are the disk files of non-leaf nodes, Leaves those of the
	// attachment leaves, Config the configuration files.
	Ancestors, Leaves, Config []hyperv.CheckpointFile
	// targets maps a file's sourcePath to where it is downloaded.
	targets map[string]string
	// Import is what the import and finish scripts receive.
	Import hyperv.CheckpointImportParams
}

// Target is where f is downloaded.
func (p checkpointRestorePlan) Target(f hyperv.CheckpointFile) string { return p.targets[f.SourcePath] }

// StagingBytes is what the staging volume receives: leaves and configuration.
func (p checkpointRestorePlan) StagingBytes() int64 {
	return sumCheckpointFiles(p.Leaves) + sumCheckpointFiles(p.Config)
}

// DestBytes is what the destination volume receives: every ancestor (written
// there), every leaf (copied there by Import-VM -Copy) and the configuration.
func (p checkpointRestorePlan) DestBytes() int64 {
	return sumCheckpointFiles(p.Ancestors) + sumCheckpointFiles(p.Leaves) + sumCheckpointFiles(p.Config)
}

func sumCheckpointFiles(files []hyperv.CheckpointFile) int64 {
	var n int64
	for _, f := range files {
		n += f.Size
	}
	return n
}

// directChildOf reports whether p is exactly dir/<one component>.
func directChildOf(p, dir string) bool {
	return filepath.Clean(p) == p && filepath.Dir(p) == filepath.Clean(dir) && filepath.Base(p) != ""
}

// planCheckpointRestore lays out m's files for a restore into
// <root>/<dirName> with staging folder restoreDir, for a VM named vmName. m
// must have passed Validate. Every target is re-checked to be a direct child
// of its folder after cleaning.
func planCheckpointRestore(m *hyperv.CheckpointManifest, root, dirName, restoreDir, vmName string) (checkpointRestorePlan, error) {
	if strings.TrimSpace(root) == "" || !filepath.IsAbs(root) {
		return checkpointRestorePlan{}, fmt.Errorf("the Hyper-V virtual machine path %q is not an absolute path", root)
	}
	if dirName == "" || dirName == "." || dirName == ".." || filepath.Base(dirName) != dirName {
		return checkpointRestorePlan{}, fmt.Errorf("invalid restore folder name %q", dirName)
	}
	dest := filepath.Join(filepath.Clean(root), dirName)
	staging := filepath.Join(filepath.Clean(restoreDir), checkpointRestoreStagingVM)
	p := checkpointRestorePlan{
		Dest:          dest,
		VHDDest:       filepath.Join(dest, checkpointRestoreVHDDir),
		ParentsDir:    filepath.Join(dest, checkpointRestoreParentsDir),
		StagingVHD:    filepath.Join(staging, checkpointRestoreVHDDir),
		StagingConfig: filepath.Join(staging, checkpointRestoreConfigDir),
		targets:       map[string]string{},
	}

	leafNode := map[string]bool{}
	for _, a := range m.Attachments {
		leafNode[a.LeafNodeID] = true
	}
	diskFile := map[string]hyperv.CheckpointFile{} // node id → its disk file
	nodePath := map[string]string{}
	place := func(f hyperv.CheckpointFile, dir string) (string, error) {
		name := path.Base(f.SourcePath)
		target := filepath.Join(dir, name)
		if !directChildOf(target, dir) || filepath.Base(target) != name {
			return "", fmt.Errorf("the manifest file %q does not map to one file in %s", f.SourcePath, dir)
		}
		p.targets[f.SourcePath] = target
		return target, nil
	}
	for _, f := range m.Files {
		switch {
		case f.Role == hyperv.RoleDisk && leafNode[f.NodeID]:
			t, err := place(f, p.StagingVHD)
			if err != nil {
				return checkpointRestorePlan{}, err
			}
			p.Leaves = append(p.Leaves, f)
			diskFile[f.NodeID], nodePath[f.NodeID] = f, t
		case f.Role == hyperv.RoleDisk:
			t, err := place(f, p.ParentsDir)
			if err != nil {
				return checkpointRestorePlan{}, err
			}
			p.Ancestors = append(p.Ancestors, f)
			diskFile[f.NodeID], nodePath[f.NodeID] = f, t
		default:
			t, err := place(f, p.StagingConfig)
			if err != nil {
				return checkpointRestorePlan{}, err
			}
			p.Config = append(p.Config, f)
			if f.Role == hyperv.RoleVMCX {
				p.Import.ConfigPath = t
			}
		}
	}
	if p.Import.ConfigPath == "" {
		return checkpointRestorePlan{}, fmt.Errorf("the manifest has no configuration (.vmcx) file")
	}

	parentOf := map[string]string{}
	for _, d := range m.Disks {
		node := hyperv.PlannedNode{NodeID: d.NodeID, Path: nodePath[d.NodeID]}
		if d.ParentNodeID != nil {
			node.ParentNodeID = *d.ParentNodeID
			parentOf[d.NodeID] = *d.ParentNodeID
		}
		if node.Path == "" {
			return checkpointRestorePlan{}, fmt.Errorf("disk node %q has no file", d.NodeID)
		}
		p.Import.Nodes = append(p.Import.Nodes, node)
	}
	for _, a := range m.Attachments {
		leaf := nodePath[a.LeafNodeID]
		chain := []string{filepath.Join(p.VHDDest, filepath.Base(leaf))}
		for id, n := parentOf[a.LeafNodeID], 0; id != ""; id, n = parentOf[id], n+1 {
			if n > len(m.Disks) {
				return checkpointRestorePlan{}, fmt.Errorf("the disk graph of slot %s %d:%d has a cycle", a.ControllerType, a.ControllerNumber, a.ControllerLocation)
			}
			chain = append(chain, nodePath[id])
		}
		p.Import.Slots = append(p.Import.Slots, hyperv.PlannedSlot{
			ControllerType: a.ControllerType, ControllerNumber: a.ControllerNumber, ControllerLocation: a.ControllerLocation,
			LeafPath: leaf, ExpectedChain: chain,
		})
	}
	p.Import.VMName = vmName
	p.Import.Dest, p.Import.VHDDest, p.Import.ParentsDir = p.Dest, p.VHDDest, p.ParentsDir
	p.Import.StagingVHD = p.StagingVHD
	p.Import.OriginalCheckpointType = m.OriginalCheckpointType
	return p, nil
}

// checkpointRestoreOperation names a checkpoint restore in messages.
func checkpointRestoreOperation(snapshotID string) string {
	return fmt.Sprintf("the Hyper-V restore of snapshot %q", snapshotID)
}

// preflightCheckpointRestore refuses a restore whose staging volume cannot
// hold the leaves and configuration, or whose destination volume (destRoot,
// the host's virtual machine path) cannot hold every disk and the
// configuration. On one volume the two needs add up.
func preflightCheckpointRestore(operation, stagingBase, destRoot string, stagingBytes, destBytes int64, remedy hypervRemedy) ([]string, error) {
	return checkHypervSpace(operation, remedy.space, checkpointRestoreSpaceNeeds(stagingBase, destRoot, stagingBytes, destBytes))
}

func checkpointRestoreSpaceNeeds(stagingBase, destRoot string, stagingBytes, destBytes int64) []hypervSpaceNeed {
	return []hypervSpaceNeed{
		{dir: stagingBase, bytes: stagingBytes, staging: true,
			what: fmt.Sprintf("%s download of the disks' newest files and the configuration", formatGiB(stagingBytes))},
		{dir: destRoot, bytes: destBytes,
			what: fmt.Sprintf("%s restored VM (every disk and the configuration)", formatGiB(destBytes))},
	}
}

// resolveCheckpointRestoreStaging chooses the staging base for a checkpoint
// restore (policy, configured or a chosen volume, as for every Hyper-V
// restore) with the checkpoint restore's own split preflight.
func resolveCheckpointRestoreStaging(policyDir string, mgr *backup.BackupManager, snapshotID, destRoot string, stagingBytes, destBytes int64) (hypervStagingChoice, error) {
	operation := checkpointRestoreOperation(snapshotID)
	return resolveHypervStaging(policyDir, mgr,
		func(base string, remedy hypervRemedy) ([]string, error) {
			return preflightCheckpointRestore(operation, base, destRoot, stagingBytes, destBytes, remedy)
		},
		func() (hypervStagingNeed, []string) {
			return hypervStagingNeed{
				Operation: operation, What: "download", Bytes: stagingBytes,
				Extra: checkpointRestoreSpaceNeeds("", destRoot, 0, destBytes)[1:],
			}, nil
		})
}

// downloadCheckpointFiles downloads every file to target(f), each staged
// beside its target and checked against its manifest size and SHA-256
// (integrity.StageAndPublish; v1 checksums are mandatory, so the hash is
// checked attested or not) before it is renamed into place. The first file
// that fails stops the download; its error names the file's sourcePath and
// no file of that name is left. It returns the check's warnings.
func downloadCheckpointFiles(ctx context.Context, provider providers.BackupProvider, files []hyperv.CheckpointFile, target func(hyperv.CheckpointFile) string, expect *integrity.Expectation) ([]string, error) {
	keys := make([]string, 0, len(files))
	for _, f := range files {
		keys = append(keys, f.BackupPath)
	}
	providers.PrepareDownloads(provider, keys)
	var warnings []string
	for _, f := range files {
		if err := ctx.Err(); err != nil {
			return warnings, err
		}
		t := target(f)
		if t == "" {
			return warnings, fmt.Errorf("%s: no download target", f.SourcePath)
		}
		if f.Checksum == "" {
			return warnings, fmt.Errorf("%s: the manifest records no checksum", f.SourcePath)
		}
		want := integrity.Stored{Size: f.Size, SHA256: f.Checksum}
		_, w, err := integrity.StageAndPublish(ctx, provider, f.BackupPath, t, want, expect)
		if err != nil {
			return warnings, fmt.Errorf("%s: %w", f.SourcePath, err)
		}
		warnings = append(warnings, w...)
	}
	return warnings, nil
}
