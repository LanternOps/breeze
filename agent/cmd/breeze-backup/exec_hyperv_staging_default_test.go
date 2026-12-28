package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/volinfo"
)

// W02 of #13125, wired into the hyperv_backup / hyperv_restore handlers.

// newDefaultStagingManager is a manager with no backup_staging_dir.
func newDefaultStagingManager(t *testing.T) *backup.BackupManager {
	t.Helper()
	return backup.NewBackupManager(backup.BackupConfig{Provider: privateTestLocalProvider(t, t.TempDir())})
}

// recordEnsure replaces ensureHypervStagingDir with a recorder that creates
// the directory (or fails every directory with err).
func recordEnsure(t *testing.T, err error) *[]string {
	t.Helper()
	return recordEnsureFunc(t, func(string) error { return err })
}

// recordEnsureFunc is recordEnsure failing each directory with fail(dir).
func recordEnsureFunc(t *testing.T, fail func(dir string) error) *[]string {
	t.Helper()
	var calls []string
	prev := ensureHypervStagingDir
	t.Cleanup(func() { ensureHypervStagingDir = prev })
	ensureHypervStagingDir = func(dir string, _ bool) error {
		calls = append(calls, dir)
		if err := fail(dir); err != nil {
			return err
		}
		return os.MkdirAll(dir, 0o700)
	}
	return &calls
}

func decodeHypervBackupResult(t *testing.T, stdout string) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal([]byte(stdout), &out); err != nil {
		t.Fatalf("parse result %q: %v", stdout, err)
	}
	return out
}

func TestExecHypervBackup_NoConfiguredDirStagesOnChosenVolumeAndRecordsIt(t *testing.T) {
	mgr := newDefaultStagingManager(t)
	var exportPath string
	stubHypervSeams(t, nil, constFree(0), nil, func(ctx context.Context, vmName, path, consistency string) (*hyperv.BackupResult, error) {
		exportPath = path
		return fakeExport(false)(ctx, vmName, path, consistency)
	})
	h := stubStagingHost(t,
		fakeStagingVolume{name: "C", free: 30 * gib, total: 200 * gib, system: true},
		fakeStagingVolume{name: "D", free: 500 * gib, total: 1000 * gib})
	ensured := recordEnsure(t, nil)
	stubEstimate(t, hyperv.ExportEstimate{Bytes: 40 * gib, VHDPaths: []string{filepath.Join(h.root("D"), "VMs", "acct.vhdx")}}, nil, nil)

	result := execHypervBackup(context.Background(), hypervBackupPayloadJSON(t), mgr)

	if !result.Success {
		t.Fatalf("backup failed: %s", result.Stderr)
	}
	want := h.stagingDir("D")
	if filepath.Dir(exportPath) != want || !strings.HasPrefix(filepath.Base(exportPath), "breeze-hyperv-") {
		t.Fatalf("exported into %q, want a breeze-hyperv-* dir under %q", exportPath, want)
	}
	if len(*ensured) != 1 || (*ensured)[0] != want {
		t.Fatalf("private dir creator called with %v, want exactly [%s]", *ensured, want)
	}
	meta, _ := decodeHypervBackupResult(t, result.Stdout)["metadata"].(map[string]any)
	if meta["stagingDir"] != want || meta["stagingSource"] != "default" {
		t.Fatalf("metadata stagingDir=%v stagingSource=%v, want %s / default", meta["stagingDir"], meta["stagingSource"], want)
	}
	assertNoHypervStagingLeft(t, want)
}

func TestExecHypervBackup_AgentYAMLDirIsNeverRelocated(t *testing.T) {
	mgr, _, configured := newStagedManager(t)
	rec := stubHypervSeams(t, nil, constFree(0), nil, fakeExport(false))
	stubStagingHost(t,
		fakeStagingVolume{name: "C", free: 900 * gib, total: 1000 * gib, system: true},
		fakeStagingVolume{name: "D", free: 900 * gib, total: 1000 * gib})
	ensured := recordEnsure(t, nil)
	stubEstimate(t, hyperv.ExportEstimate{Bytes: 40 * gib}, nil, nil)
	// The configured directory's volume has 5 GiB free.
	prevSpace := hypervVolumeSpace
	hypervVolumeSpace = func(dir string) (vi volinfo.Info, err error) {
		if strings.HasPrefix(dir, configured) {
			return volinfo.Info{Root: configured, Free: 5 * gib, Total: 100 * gib}, nil
		}
		return prevSpace(dir)
	}
	t.Cleanup(func() { hypervVolumeSpace = prevSpace })

	result := execHypervBackup(context.Background(), hypervBackupPayloadJSON(t), mgr)

	if result.Success || rec.exportCalls != 0 {
		t.Fatalf("want W01's refusal before Export-VM, got success=%t exports=%d", result.Success, rec.exportCalls)
	}
	for _, want := range []string{"staging_volume_low: not enough free space", configured, "backup_staging_dir"} {
		if !strings.Contains(result.Stderr, want) {
			t.Fatalf("refusal %q does not mention %q", result.Stderr, want)
		}
	}
	if len(*ensured) != 0 {
		t.Fatalf("a configured dir must never go through the default dir creator, got %v", *ensured)
	}
}

func TestExecHypervBackup_AgentYAMLDirIsUsedAndRecorded(t *testing.T) {
	mgr, _, configured := newStagedManager(t)
	var exportPath string
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil,
		func(ctx context.Context, vmName, path, consistency string) (*hyperv.BackupResult, error) {
			exportPath = path
			return fakeExport(false)(ctx, vmName, path, consistency)
		})
	ensured := recordEnsure(t, nil)

	result := execHypervBackup(context.Background(), hypervBackupPayloadJSON(t), mgr)

	if !result.Success {
		t.Fatalf("backup failed: %s", result.Stderr)
	}
	if filepath.Dir(exportPath) != configured || len(*ensured) != 0 {
		t.Fatalf("exported into %q (ensure calls %v), want under the configured %q with no default dir created", exportPath, *ensured, configured)
	}
	meta, _ := decodeHypervBackupResult(t, result.Stdout)["metadata"].(map[string]any)
	if meta["stagingDir"] != configured || meta["stagingSource"] != "agent_yaml" {
		t.Fatalf("metadata stagingDir=%v stagingSource=%v, want %s / agent_yaml", meta["stagingDir"], meta["stagingSource"], configured)
	}
}

func TestEnsureDefaultStagingDir_FailureFailsTheRun(t *testing.T) {
	mgr := newDefaultStagingManager(t)
	rec := stubHypervSeams(t, nil, constFree(0), nil, fakeExport(false))
	stubStagingHost(t, fakeStagingVolume{name: "D", free: 500 * gib, total: 1000 * gib})
	recordEnsure(t, errors.New("private staging path is a reparse point"))
	stubEstimate(t, hyperv.ExportEstimate{Bytes: 40 * gib}, nil, nil)

	result := execHypervBackup(context.Background(), hypervBackupPayloadJSON(t), mgr)

	if result.Success || rec.exportCalls != 0 {
		t.Fatalf("want the run refused before Export-VM, got success=%t exports=%d", result.Success, rec.exportCalls)
	}
	for _, want := range []string{"cannot prepare a Hyper-V staging directory", "reparse point", "backup_staging_dir"} {
		if !strings.Contains(result.Stderr, want) {
			t.Fatalf("error %q does not mention %q", result.Stderr, want)
		}
	}
	if strings.Contains(result.Stderr, hypervStagingLowToken) {
		t.Fatalf("a directory that cannot be prepared is not a space problem: %q", result.Stderr)
	}
}

// A volume whose staging directory cannot be created private (read-only, or
// a Breeze folder someone else made) does not fail the run when another
// volume qualifies: the next one is used and the run says why.
func TestEnsureDefaultStagingDir_FailureFallsThroughToTheNextVolume(t *testing.T) {
	mgr := newDefaultStagingManager(t)
	var exportPath string
	stubHypervSeams(t, nil, constFree(0), nil, func(ctx context.Context, vmName, path, consistency string) (*hyperv.BackupResult, error) {
		exportPath = path
		return fakeExport(false)(ctx, vmName, path, consistency)
	})
	h := stubStagingHost(t,
		fakeStagingVolume{name: "C", free: 900 * gib, total: 1000 * gib, system: true},
		fakeStagingVolume{name: "D", free: 500 * gib, total: 1000 * gib})
	ensured := recordEnsureFunc(t, func(dir string) error {
		if dir == h.stagingDir("D") {
			return errors.New("private staging path is a reparse point")
		}
		return nil
	})
	stubEstimate(t, hyperv.ExportEstimate{Bytes: 40 * gib}, nil, nil)

	result := execHypervBackup(context.Background(), hypervBackupPayloadJSON(t), mgr)

	if !result.Success {
		t.Fatalf("backup failed: %s", result.Stderr)
	}
	if len(*ensured) != 2 || filepath.Dir(exportPath) != h.stagingDir("C") {
		t.Fatalf("ensured %v, exported into %q; want D tried, then staging on C", *ensured, exportPath)
	}
	warning, _ := decodeHypervBackupResult(t, result.Stdout)["warning"].(string)
	if want := "staging directory " + h.stagingDir("D") + " could not be used: private staging path is a reparse point"; !strings.Contains(warning, want) {
		t.Fatalf("warning %q does not contain %q", warning, want)
	}
}

func TestExecHypervBackup_DefaultStagingRefusalNamesEveryVolume(t *testing.T) {
	mgr := newDefaultStagingManager(t)
	rec := stubHypervSeams(t, nil, constFree(0), nil, fakeExport(false))
	h := stubStagingHost(t,
		fakeStagingVolume{name: "C", free: 30 * gib, total: 100 * gib, system: true},
		fakeStagingVolume{name: "D", free: 45 * gib, total: 100 * gib})
	ensured := recordEnsure(t, nil)
	stubEstimate(t, hyperv.ExportEstimate{Bytes: 40 * gib}, nil, nil)

	result := execHypervBackup(context.Background(), hypervBackupPayloadJSON(t), mgr)

	if result.Success || rec.exportCalls != 0 || len(*ensured) != 0 {
		t.Fatalf("want a refusal before any directory or export, got success=%t exports=%d ensured=%v", result.Success, rec.exportCalls, *ensured)
	}
	for _, want := range []string{"staging_volume_low: no volume on this host can stage", h.root("C") + " needs 30.0 GiB more", h.root("D") + " needs 5.0 GiB more"} {
		if !strings.Contains(result.Stderr, want) {
			t.Fatalf("refusal %q does not mention %q", result.Stderr, want)
		}
	}
}

// A VM the estimate could not use fails with its own message, never a
// staging refusal, with or without a configured staging dir (W01 rule).
func TestExecHypervBackup_DefaultStagingVMFactIsNotAStagingRefusal(t *testing.T) {
	mgr := newDefaultStagingManager(t)
	rec := stubHypervSeams(t, nil, constFree(0), nil, fakeExport(false))
	stubStagingHost(t, fakeStagingVolume{name: "C", free: 900 * gib, total: 1000 * gib, system: true})
	ensured := recordEnsure(t, nil)
	stubEstimate(t, hyperv.ExportEstimate{}, &selectionError{"no VM with this name exists on this host", hyperv.ErrVMNotFound}, nil)

	result := execHypervBackup(context.Background(), hypervBackupPayloadJSON(t), mgr)

	if result.Success || rec.exportCalls != 0 || len(*ensured) != 0 {
		t.Fatalf("want a VM failure before staging, got success=%t exports=%d ensured=%v", result.Success, rec.exportCalls, *ensured)
	}
	if !strings.Contains(result.Stderr, "no VM with this name exists") || strings.Contains(result.Stderr, hypervStagingLowToken) {
		t.Fatalf("error %q: want the VM's own message without %s", result.Stderr, hypervStagingLowToken)
	}
}

func TestExecHypervBackup_DefaultStagingUnknownSizeWarns(t *testing.T) {
	mgr := newDefaultStagingManager(t)
	var exportPath string
	stubHypervSeams(t, nil, constFree(0), nil, func(ctx context.Context, vmName, path, consistency string) (*hyperv.BackupResult, error) {
		exportPath = path
		return fakeExport(false)(ctx, vmName, path, consistency)
	})
	h := stubStagingHost(t,
		fakeStagingVolume{name: "C", free: 900 * gib, total: 1000 * gib, system: true},
		fakeStagingVolume{name: "D", free: 50 * gib, total: 1000 * gib})
	recordEnsure(t, nil)
	stubEstimate(t, hyperv.ExportEstimate{}, errors.New("Get-VHD : access denied"), nil)

	result := execHypervBackup(context.Background(), hypervBackupPayloadJSON(t), mgr)

	if !result.Success {
		t.Fatalf("backup failed: %s", result.Stderr)
	}
	if filepath.Dir(exportPath) != h.stagingDir("D") {
		t.Fatalf("exported into %q, want under D", exportPath)
	}
	warning, _ := decodeHypervBackupResult(t, result.Stdout)["warning"].(string)
	if !strings.Contains(warning, "staging location chosen without a size estimate") {
		t.Fatalf("warning %q does not say the location was chosen without a size", warning)
	}
}

func TestExecHypervRestore_DefaultCountsTheImportCopyOnSharedVolume(t *testing.T) {
	mgr := newDefaultStagingManager(t)
	uploadHypervTestSnapshot(t, mgr.GetProvider(), "hv-restore-default", 40*gib)
	var importRoot string
	h := (*fakeStagingHost)(nil)
	rec := stubHypervSeams(t, nil, constFree(0), func() (string, error) {
		return filepath.Join(h.root("D"), "Hyper-V", "Virtual Hard Disks"), nil
	}, nil)
	importHypervVM = func(root, vmName string) (*hyperv.RestoreResult, error) {
		rec.importCalls++
		importRoot = root
		return &hyperv.RestoreResult{VMName: vmName, Status: "completed"}, nil
	}
	// D (the import destination, headroom 20 GiB) holds one 40 GiB copy but
	// not two; E holds one.
	h = stubStagingHost(t,
		fakeStagingVolume{name: "C", free: 30 * gib, total: 200 * gib, system: true},
		fakeStagingVolume{name: "D", free: 90 * gib, total: 200 * gib},
		fakeStagingVolume{name: "E", free: 70 * gib, total: 200 * gib})
	ensured := recordEnsure(t, nil)

	result := execHypervRestore(context.Background(), hypervRestorePayload(t, "hv-restore-default"), mgr)

	if !result.Success {
		t.Fatalf("restore failed: %s", result.Stderr)
	}
	if want := h.stagingDir("E"); len(*ensured) != 1 || (*ensured)[0] != want || !strings.HasPrefix(importRoot, want+string(filepath.Separator)) {
		t.Fatalf("staged at %q (ensured %v), want under %q", importRoot, *ensured, want)
	}
	assertNoHypervStagingLeft(t, h.stagingDir("E"))
}

func TestResolveHypervStaging_VolumeListFailureFallsBackToTempWithWarning(t *testing.T) {
	stubStagingHost(t)
	hypervFixedVolumes = func() ([]string, error) { return nil, errors.New("partition list unavailable") }
	ensured := recordEnsure(t, nil)
	var preflightBase string
	choice, err := resolveHypervStaging("", newDefaultStagingManager(t),
		func(base string, _ hypervRemedy) ([]string, error) { preflightBase = base; return nil, nil },
		func() (hypervStagingNeed, []string) {
			t.Fatal("the need is not built when no volume can be listed")
			return hypervStagingNeed{}, nil
		})
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if choice.Base != os.TempDir() || preflightBase != os.TempDir() || len(*ensured) != 0 {
		t.Fatalf("choice=%+v preflight=%q ensured=%v, want the temp dir with W01's preflight", choice, preflightBase, *ensured)
	}
	if len(choice.Warnings) != 1 || !strings.Contains(choice.Warnings[0], "partition list unavailable") {
		t.Fatalf("warnings = %q, want one naming the enumeration failure", choice.Warnings)
	}
}

// ensureHypervDefaultStagingDir with the real securefs: a data volume's
// Breeze folder is created private, and an existing one that is not private
// (a user pre-created it, or it is a link) is refused, never re-permissioned.
func TestEnsureHypervDefaultStagingDir_PrivateParentOnDataVolume(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX modes stand in for the Windows DACL here; the lab covers Windows")
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Run("created private", func(t *testing.T) {
		dir := hypervDefaultStagingDir(filepath.Join(root, "fresh"), false)
		if err := os.MkdirAll(filepath.Join(root, "fresh"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := ensureHypervDefaultStagingDir(dir, false); err != nil {
			t.Fatalf("ensure: %v", err)
		}
		for _, d := range []string{filepath.Dir(dir), dir} {
			fi, err := os.Stat(d)
			if err != nil || fi.Mode().Perm() != 0o700 {
				t.Fatalf("%s: mode %v err %v, want 0700", d, fi.Mode().Perm(), err)
			}
		}
		if err := ensureHypervDefaultStagingDir(dir, false); err != nil {
			t.Fatalf("second ensure on our own directories: %v", err)
		}
	})
	t.Run("existing open folder refused and left as is", func(t *testing.T) {
		vol := filepath.Join(root, "open")
		if err := os.MkdirAll(filepath.Join(vol, "Breeze"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(filepath.Join(vol, "Breeze"), 0o755); err != nil {
			t.Fatal(err)
		}
		dir := hypervDefaultStagingDir(vol, false)
		err := ensureHypervDefaultStagingDir(dir, false)
		if err == nil || !strings.Contains(err.Error(), "is not private to SYSTEM and Administrators") {
			t.Fatalf("err = %v, want the not-private refusal", err)
		}
		fi, _ := os.Stat(filepath.Join(vol, "Breeze"))
		if fi.Mode().Perm() != 0o755 {
			t.Fatalf("existing folder re-permissioned to %v", fi.Mode().Perm())
		}
		if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Fatalf("staging dir created under a refused folder: %v", err)
		}
	})
	t.Run("a link in place of the Breeze folder is refused", func(t *testing.T) {
		vol := filepath.Join(root, "linked")
		target := filepath.Join(root, "elsewhere")
		for _, d := range []string{vol, target} {
			if err := os.MkdirAll(d, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Symlink(target, filepath.Join(vol, "Breeze")); err != nil {
			t.Fatal(err)
		}
		if err := ensureHypervDefaultStagingDir(hypervDefaultStagingDir(vol, false), false); err == nil {
			t.Fatal("want a refusal for a linked Breeze folder")
		}
		if entries, _ := os.ReadDir(target); len(entries) != 0 {
			t.Fatalf("staging created through the link: %v", entries)
		}
	})
}
