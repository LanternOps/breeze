//go:build windows

package hyperv

import "context"

// Windows runners of the checkpoint restore's import (checkpoint_import.go
// builds and parses; checkpoint_import_stub.go holds the non-Windows stubs).
// Each changes the host, so none starts once ctx is done and none is killed
// by ctx once started (runUncancelled); only its timeout stops it.

// ImportCheckpointTree re-parents the planned chains, binds every drive to
// its manifest leaf and imports the staged configuration as a copy with a
// new id into p.Dest. It returns the new VM's id. A failure after Import-VM
// registered the VM can leave a VM whose id is not returned: find it with
// FindVMsUnder(p.Dest).
func ImportCheckpointTree(ctx context.Context, p CheckpointImportParams) (vmID string, err error) {
	return importCheckpointTreeWith(ctx, runPSContext, p)
}

// FinishCheckpointImport renames VM vmID to p.VMName, verifies every chain
// against the plan and puts the checkpoint type back. Safe to re-run.
func FinishCheckpointImport(ctx context.Context, vmID string, p CheckpointImportParams) (*RestoreResult, error) {
	return finishCheckpointImportWith(ctx, runPSContext, vmID, p)
}

// RemoveImportedVM removes VM vmID and then, only when it is gone and no
// other VM keeps a file there, the folder dest.
func RemoveImportedVM(ctx context.Context, vmID, dest string) (vmRemoved, destRemoved bool, err error) {
	return removeImportedVMWith(ctx, runPSContext, vmID, dest)
}

// FindVMsUnder lists the ids of VMs keeping a file in dest or under it.
func FindVMsUnder(ctx context.Context, dest string) ([]string, error) {
	return findVMsUnderWith(ctx, runPSContext, dest)
}
