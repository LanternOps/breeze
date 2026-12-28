package main

import (
	"context"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/hyperv"
)

// W06 of #13125: layout, preflight and verified download of a checkpoint restore.

func TestPlanCheckpointRestore_AncestorsInParentsLeavesInStaging(t *testing.T) {
	m, content := newCheckpointRestoreManifest("hv-plan")
	root, restoreDir := t.TempDir(), t.TempDir()
	const dirName = "breeze-restore-app01-x"
	p, err := planCheckpointRestore(m, root, dirName, restoreDir, "APP01-restored")
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	dest := filepath.Join(root, dirName)
	staging := filepath.Join(restoreDir, "vm")
	stagingVHD := filepath.Join(staging, "Virtual Hard Disks")
	stagingCfg := filepath.Join(staging, "Virtual Machines")
	if p.Dest != dest {
		t.Fatalf("Dest = %q, want %q", p.Dest, dest)
	}
	if len(p.Ancestors) != 1 || p.Ancestors[0].SourcePath != "Virtual Hard Disks/"+cpRestoreBase {
		t.Fatalf("Ancestors = %+v, want only %s", p.Ancestors, cpRestoreBase)
	}
	if got, want := p.Target(p.Ancestors[0]), filepath.Join(dest, "Parents", cpRestoreBase); got != want {
		t.Fatalf("ancestor target = %q, want %q (inside Dest/Parents, not Dest/Virtual Hard Disks)", got, want)
	}
	if len(p.Leaves) != 3 {
		t.Fatalf("Leaves = %d, want 3", len(p.Leaves))
	}
	for _, f := range p.Leaves {
		if got, want := p.Target(f), filepath.Join(stagingVHD, path.Base(f.SourcePath)); got != want {
			t.Fatalf("leaf %s target = %q, want %q (staging Virtual Hard Disks)", f.SourcePath, got, want)
		}
	}
	if len(p.Config) != 3 {
		t.Fatalf("Config = %d files, want 3", len(p.Config))
	}
	wantVMCX := ""
	for _, f := range p.Config {
		want := filepath.Join(stagingCfg, path.Base(f.SourcePath))
		if got := p.Target(f); got != want {
			t.Fatalf("config %s target = %q, want %q (staging Virtual Machines)", f.SourcePath, got, want)
		}
		if f.Role == hyperv.RoleVMCX {
			wantVMCX = want
		}
	}
	imp := p.Import
	if wantVMCX == "" || imp.ConfigPath != wantVMCX {
		t.Fatalf("Import.ConfigPath = %q, want the vmcx target %q", imp.ConfigPath, wantVMCX)
	}
	if imp.ParentsDir != filepath.Join(dest, "Parents") || imp.VHDDest != filepath.Join(dest, "Virtual Hard Disks") || imp.StagingVHD != stagingVHD {
		t.Fatalf("Import dirs = parents %q vhd %q staging %q, want %q %q %q", imp.ParentsDir, imp.VHDDest, imp.StagingVHD,
			filepath.Join(dest, "Parents"), filepath.Join(dest, "Virtual Hard Disks"), stagingVHD)
	}
	if imp.Dest != dest || imp.VMName != "APP01-restored" || imp.OriginalCheckpointType != "Production" {
		t.Fatalf("Import = dest %q name %q type %q, want %q APP01-restored Production", imp.Dest, imp.VMName, imp.OriginalCheckpointType, dest)
	}

	// Nodes: path where the file is downloaded, and the parent link.
	wantNodes := map[string]hyperv.PlannedNode{
		"d0": {NodeID: "d0", Path: filepath.Join(dest, "Parents", cpRestoreBase)},
		"d1": {NodeID: "d1", ParentNodeID: "d0", Path: filepath.Join(stagingVHD, cpRestoreChild)},
		"d2": {NodeID: "d2", Path: filepath.Join(stagingVHD, "data.vhdx")},
		"d3": {NodeID: "d3", Path: filepath.Join(stagingVHD, "data~3.vhdx")},
	}
	if len(imp.Nodes) != len(wantNodes) {
		t.Fatalf("Nodes = %+v, want %d nodes", imp.Nodes, len(wantNodes))
	}
	for _, n := range imp.Nodes {
		if want := wantNodes[n.NodeID]; n != want {
			t.Fatalf("node %s = %+v, want %+v (ParentNodeID carried from the manifest)", n.NodeID, n, want)
		}
	}

	// Slots: the expected chain is the leaf in Dest/Virtual Hard Disks, then every ancestor.
	vhd := filepath.Join(dest, "Virtual Hard Disks")
	wantChains := map[int][]string{
		0: {filepath.Join(vhd, cpRestoreChild), filepath.Join(dest, "Parents", cpRestoreBase)},
		1: {filepath.Join(vhd, "data.vhdx")},
		2: {filepath.Join(vhd, "data~3.vhdx")},
	}
	if len(imp.Slots) != 3 {
		t.Fatalf("Slots = %d, want 3", len(imp.Slots))
	}
	for _, s := range imp.Slots {
		if s.ControllerType != "SCSI" || s.ControllerNumber != 0 {
			t.Fatalf("slot %+v, want SCSI controller 0", s)
		}
		want, ok := wantChains[s.ControllerLocation]
		if !ok || !reflect.DeepEqual(s.ExpectedChain, want) {
			t.Fatalf("slot SCSI 0:%d ExpectedChain = %v, want %v", s.ControllerLocation, s.ExpectedChain, want)
		}
	}

	var staged, all int64
	for _, f := range m.Files {
		all += int64(len(content[f.SourcePath]))
		if f.NodeID != "d0" {
			staged += int64(len(content[f.SourcePath]))
		}
	}
	if p.StagingBytes() != staged {
		t.Fatalf("StagingBytes = %d, want leaves+config = %d", p.StagingBytes(), staged)
	}
	if p.DestBytes() != all {
		t.Fatalf("DestBytes = %d, want every disk + config = %d", p.DestBytes(), all)
	}
}

func TestPlanCheckpointRestore_RefusesBadRootOrDirName(t *testing.T) {
	m, _ := newCheckpointRestoreManifest("hv-plan-bad")
	abs := t.TempDir()
	cases := []struct {
		name, root, dirName string
	}{
		{"relative root", filepath.Join("relative", "vms"), "breeze-restore-x"},
		{"empty root", "", "breeze-restore-x"},
		{"blank root", "   ", "breeze-restore-x"},
		{"dirName with a separator", abs, "breeze-restore-x" + string(filepath.Separator) + "y"},
		{"dirName with a slash", abs, "a/b"},
		{"empty dirName", abs, ""},
		{"dot dirName", abs, "."},
		{"dot-dot dirName", abs, ".."},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := planCheckpointRestore(m, tc.root, tc.dirName, t.TempDir(), "APP01"); err == nil {
				t.Fatalf("root %q dirName %q: want an error, got nil", tc.root, tc.dirName)
			}
		})
	}
}

// corruptCPRestoreObject replaces f's stored object with mutate(original).
func corruptCPRestoreObject(t *testing.T, h *cpRestoreHarness, content cpRestoreContent, f hyperv.CheckpointFile, mutate func([]byte) []byte) {
	t.Helper()
	data := mutate(append([]byte(nil), content[f.SourcePath]...))
	local := filepath.Join(t.TempDir(), "corrupt")
	if err := os.WriteFile(local, data, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := h.store.Upload(local, f.BackupPath); err != nil {
		t.Fatalf("overwrite stored object %s: %v", f.BackupPath, err)
	}
}

func cpRestoreFileBySource(t *testing.T, m *hyperv.CheckpointManifest, src string) hyperv.CheckpointFile {
	t.Helper()
	for _, f := range m.Files {
		if f.SourcePath == src {
			return f
		}
	}
	t.Fatalf("manifest has no file %s", src)
	return hyperv.CheckpointFile{}
}

func targetIn(dir string) func(hyperv.CheckpointFile) string {
	return func(f hyperv.CheckpointFile) string { return filepath.Join(dir, path.Base(f.SourcePath)) }
}

func TestDownloadCheckpointFiles_VerifiesEveryFileBeforeReparent(t *testing.T) {
	h := newCPRestoreHarness(t)
	m, content := newCheckpointRestoreManifest("hv-dl-verify")
	publishCheckpointRestoreSnapshot(t, h.store, m.ID, m, content, m.Files)
	const bad = "Virtual Hard Disks/data.vhdx"
	corruptCPRestoreObject(t, h, content, cpRestoreFileBySource(t, m, bad), func(b []byte) []byte {
		for i := range b {
			b[i] = 'Z' // same size, different bytes
		}
		return b
	})
	dir := t.TempDir()
	_, err := downloadCheckpointFiles(context.Background(), h.store, m.Files, targetIn(dir), nil)
	if err == nil || !strings.Contains(err.Error(), bad) {
		t.Fatalf("want an error naming %q, got %v", bad, err)
	}
	if _, serr := os.Stat(filepath.Join(dir, "data.vhdx")); !os.IsNotExist(serr) {
		t.Fatalf("data.vhdx must not exist after failing verification (stat err %v)", serr)
	}
	// Only files that verified before the failing one may remain: no staging temp file.
	allowed := map[string]bool{cpRestoreBase: true, cpRestoreChild: true}
	entries, rerr := os.ReadDir(dir)
	if rerr != nil {
		t.Fatal(rerr)
	}
	for _, e := range entries {
		if !allowed[e.Name()] {
			t.Fatalf("unexpected leftover %q in the target dir; want only verified files %v", e.Name(), allowed)
		}
	}
}

func TestDownloadCheckpointFiles_UnattestedStillChecksHashes(t *testing.T) {
	t.Run("one flipped byte is refused with no expectation", func(t *testing.T) {
		h := newCPRestoreHarness(t)
		m, content := newCheckpointRestoreManifest("hv-dl-flip")
		publishCheckpointRestoreSnapshot(t, h.store, m.ID, m, content, m.Files)
		const bad = "Virtual Hard Disks/APP01.vhdx"
		corruptCPRestoreObject(t, h, content, cpRestoreFileBySource(t, m, bad), func(b []byte) []byte {
			b[len(b)-1] ^= 0x01
			return b
		})
		dir := t.TempDir()
		_, err := downloadCheckpointFiles(context.Background(), h.store, m.Files, targetIn(dir), nil)
		if err == nil || !strings.Contains(err.Error(), bad) {
			t.Fatalf("want a hash failure naming %q, got %v", bad, err)
		}
		if _, serr := os.Stat(filepath.Join(dir, cpRestoreChild)); !os.IsNotExist(serr) {
			t.Fatalf("%s must not be published after a hash mismatch (stat err %v)", cpRestoreChild, serr)
		}
	})
	t.Run("intact files are all published with their exact bytes", func(t *testing.T) {
		h := newCPRestoreHarness(t)
		m, content := newCheckpointRestoreManifest("hv-dl-ok")
		publishCheckpointRestoreSnapshot(t, h.store, m.ID, m, content, m.Files)
		dir := t.TempDir()
		if _, err := downloadCheckpointFiles(context.Background(), h.store, m.Files, targetIn(dir), nil); err != nil {
			t.Fatalf("download: %v", err)
		}
		for _, f := range m.Files {
			got, err := os.ReadFile(filepath.Join(dir, path.Base(f.SourcePath)))
			if err != nil {
				t.Fatalf("target for %s missing: %v", f.SourcePath, err)
			}
			if string(got) != string(content[f.SourcePath]) {
				t.Fatalf("%s: got %d bytes that differ from the stored ones, want the exact bytes", f.SourcePath, len(got))
			}
		}
		entries, _ := os.ReadDir(dir)
		if len(entries) != len(m.Files) {
			t.Fatalf("target dir holds %d entries, want exactly %d (no temp files)", len(entries), len(m.Files))
		}
	})
}

func TestPreflightCheckpointRestore_SplitVolumes(t *testing.T) {
	const total = int64(2) << 40
	const stagingBytes, destBytes = 100 * gib, 300 * gib
	headroom := hypervHeadroom(total, false)
	needE, needD := stagingBytes+headroom, destBytes+headroom
	cases := []struct {
		name         string
		eFree, dFree int64
		wantDir      string // "E", "D" or "" for success
	}{
		{"destination volume short", needE + gib, needD - gib, "D"},
		{"staging volume short", needE - gib, needD + gib, "E"},
		{"both fit", needE + gib, needD + gib, ""},
		{"exactly enough on both", needE, needD, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			eDir, dDir := t.TempDir(), t.TempDir()
			free := func(dir string) (int64, error) {
				if dir == eDir {
					return tc.eFree, nil
				}
				return tc.dFree, nil
			}
			stubHypervSeams(t, nil, free, func() (string, error) { return dDir, nil }, nil)
			stubVolume(t, total, false)
			prevKey := hypervVolumeKey
			hypervVolumeKey = func(dir string) string { return dir } // two volumes
			t.Cleanup(func() { hypervVolumeKey = prevKey })

			_, err := preflightCheckpointRestore("the test restore", eDir, dDir, stagingBytes, destBytes, hypervRemedyDefault)
			if tc.wantDir == "" {
				if err != nil {
					t.Fatalf("want nil when both volumes fit, got %v", err)
				}
				return
			}
			want, other := dDir, eDir
			if tc.wantDir == "E" {
				want, other = eDir, dDir
			}
			if err == nil || !strings.HasPrefix(err.Error(), "staging_volume_low:") {
				t.Fatalf("want an error starting staging_volume_low:, got %v", err)
			}
			if !strings.Contains(err.Error(), want) || strings.Contains(err.Error(), other) {
				t.Fatalf("error %q must name the %s dir %q and not %q", err, tc.wantDir, want, other)
			}
		})
	}
}

// Not parallel: it must read the seam before any stub replaces it.
func TestHypervImportTargetDir_IsTheVirtualMachinePath(t *testing.T) {
	got := reflect.ValueOf(hypervImportTargetDir).Pointer()
	want := reflect.ValueOf(hyperv.DefaultVirtualMachinePath).Pointer()
	if got != want {
		t.Fatal("hypervImportTargetDir must be hyperv.DefaultVirtualMachinePath (the host's virtual machine path), not the virtual hard disk path")
	}
}
