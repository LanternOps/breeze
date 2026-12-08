package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
)

// W02 of #13125: restore-side and edge cases of the default staging location.

// stubImport records where Import-VM was pointed.
func stubImport(t *testing.T, rec *hypervSeamRecorder) *string {
	t.Helper()
	var importRoot string
	importHypervVM = func(root, vmName string) (*hyperv.RestoreResult, error) {
		rec.importCalls++
		importRoot = root
		return &hyperv.RestoreResult{VMName: vmName, Status: "completed"}, nil
	}
	return &importRoot
}

func TestExecHypervRestore_DefaultUnknownSizeNeverStagesOnSystemVolume(t *testing.T) {
	mgr := newDefaultStagingManager(t)
	uploadHypervTestSnapshot(t, mgr.GetProvider(), "hv-restore-nosize", 0)
	rec := stubHypervSeams(t, nil, constFree(0), func() (string, error) { return t.TempDir(), nil }, nil)
	importRoot := stubImport(t, rec)
	h := stubStagingHost(t,
		fakeStagingVolume{name: "C", free: 900 * gib, total: 1000 * gib, system: true},
		fakeStagingVolume{name: "D", free: 50 * gib, total: 1000 * gib})
	recordEnsure(t, nil)

	result := execHypervRestore(context.Background(), hypervRestorePayload(t, "hv-restore-nosize"), mgr)

	if !result.Success {
		t.Fatalf("restore failed: %s", result.Stderr)
	}
	if !strings.HasPrefix(*importRoot, h.stagingDir("D")+string(filepath.Separator)) {
		t.Fatalf("staged at %q, want under D (never the system volume without a size)", *importRoot)
	}
	if want := "staging location chosen without a size estimate (the snapshot records no size): " + h.stagingDir("D"); !strings.Contains(result.Stdout, want) {
		t.Fatalf("result %s does not carry the warning %q", result.Stdout, want)
	}
}

func TestExecHypervRestore_DefaultUnknownSizeOnlySystemVolumeRefused(t *testing.T) {
	mgr := newDefaultStagingManager(t)
	uploadHypervTestSnapshot(t, mgr.GetProvider(), "hv-restore-nosize-c", 0)
	rec := stubHypervSeams(t, nil, constFree(0), func() (string, error) { return t.TempDir(), nil }, nil)
	stubStagingHost(t, fakeStagingVolume{name: "C", free: 900 * gib, total: 1000 * gib, system: true})
	ensured := recordEnsure(t, nil)

	result := execHypervRestore(context.Background(), hypervRestorePayload(t, "hv-restore-nosize-c"), mgr)

	if result.Success || rec.importCalls != 0 || len(*ensured) != 0 {
		t.Fatalf("want a refusal before any download, got success=%t imports=%d ensured=%v", result.Success, rec.importCalls, *ensured)
	}
	if !strings.Contains(result.Stderr, "staging_volume_low: refusing the Hyper-V restore of snapshot \"hv-restore-nosize-c\": its size cannot be read") {
		t.Fatalf("error %q is not the unknown-size system-volume refusal", result.Stderr)
	}
}

func TestExecHypervRestore_DefaultImportDirLookupFailureWarns(t *testing.T) {
	mgr := newDefaultStagingManager(t)
	uploadHypervTestSnapshot(t, mgr.GetProvider(), "hv-restore-noimport", 40*gib)
	rec := stubHypervSeams(t, nil, constFree(0), func() (string, error) { return "", errors.New("Get-VMHost failed") }, nil)
	importRoot := stubImport(t, rec)
	h := stubStagingHost(t,
		fakeStagingVolume{name: "C", free: 30 * gib, total: 200 * gib, system: true},
		fakeStagingVolume{name: "D", free: 90 * gib, total: 200 * gib})
	recordEnsure(t, nil)

	result := execHypervRestore(context.Background(), hypervRestorePayload(t, "hv-restore-noimport"), mgr)

	if !result.Success {
		t.Fatalf("restore failed: %s", result.Stderr)
	}
	if !strings.HasPrefix(*importRoot, h.stagingDir("D")+string(filepath.Separator)) {
		t.Fatalf("staged at %q, want under D", *importRoot)
	}
	if want := "free-space preflight skipped for the import destination: Get-VMHost failed"; !strings.Contains(result.Stdout, want) {
		t.Fatalf("result %s does not carry the warning %q", result.Stdout, want)
	}
}

func TestExecHypervRestore_AgentYAMLDirIsUsedAsIs(t *testing.T) {
	mgr, _, configured := newStagedManager(t)
	uploadHypervTestSnapshot(t, mgr.GetProvider(), "hv-restore-configured", 1*gib)
	rec := stubHypervSeams(t, nil, constFree(500*gib), func() (string, error) { return t.TempDir(), nil }, nil)
	importRoot := stubImport(t, rec)
	ensured := recordEnsure(t, nil)

	result := execHypervRestore(context.Background(), hypervRestorePayload(t, "hv-restore-configured"), mgr)

	if !result.Success {
		t.Fatalf("restore failed: %s", result.Stderr)
	}
	if !strings.HasPrefix(*importRoot, configured+string(filepath.Separator)) || len(*ensured) != 0 {
		t.Fatalf("staged at %q (ensured %v), want under the configured %q with no default dir created", *importRoot, *ensured, configured)
	}
}

// A blank backup_staging_dir is no setting at all: the default is chosen.
func TestResolveHypervStaging_BlankConfiguredDirIsUnset(t *testing.T) {
	h := stubStagingHost(t, fakeStagingVolume{name: "D", free: 500 * gib, total: 1000 * gib})
	ensured := recordEnsure(t, nil)
	mgr := backup.NewBackupManager(backup.BackupConfig{Provider: privateTestLocalProvider(t, t.TempDir()), StagingDir: "   "})
	choice, err := resolveHypervStaging("", mgr,
		func(base string, _ hypervRemedy) ([]string, error) {
			t.Fatalf("W01 preflight ran on %q", base)
			return nil, nil
		},
		func() (hypervStagingNeed, []string) {
			return hypervStagingNeed{Operation: "op", What: "VM export", Bytes: gib}, nil
		})
	if err != nil || choice.Base != h.stagingDir("D") || choice.Source != hypervStagingSourceDefault || len(*ensured) != 1 {
		t.Fatalf("choice=%+v err=%v ensured=%v, want D's default dir", choice, err, *ensured)
	}
}

// Every candidate's directory fails: the run fails naming each reason, and
// the warnings of a later success come in order (need, skipped, choice).
func TestResolveHypervStaging_WarningOrderAndAllFailing(t *testing.T) {
	h := stubStagingHost(t,
		fakeStagingVolume{name: "D", free: 500 * gib, total: 1000 * gib},
		fakeStagingVolume{name: "E", free: 400 * gib, total: 1000 * gib})
	build := func() (hypervStagingNeed, []string) {
		return hypervStagingNeed{Operation: "op", What: "VM export", BytesErr: errors.New("no size")}, []string{"need warning"}
	}
	recordEnsureFunc(t, func(dir string) error {
		if dir == h.stagingDir("D") {
			return errors.New("read-only")
		}
		return nil
	})
	choice, err := resolveHypervStaging("", newDefaultStagingManager(t), nil, build)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	want := []string{
		"need warning",
		"staging directory " + h.stagingDir("D") + " could not be used: read-only",
		"staging location chosen without a size estimate (no size): " + h.stagingDir("E"),
	}
	if strings.Join(choice.Warnings, "|") != strings.Join(want, "|") {
		t.Fatalf("warnings = %q, want %q", choice.Warnings, want)
	}

	recordEnsure(t, errors.New("read-only"))
	_, err = resolveHypervStaging("", newDefaultStagingManager(t), nil, build)
	if err == nil || !strings.HasPrefix(err.Error(), "cannot prepare a Hyper-V staging directory for op: ") ||
		!strings.Contains(err.Error(), h.stagingDir("D")) || !strings.Contains(err.Error(), h.stagingDir("E")) {
		t.Fatalf("err = %v, want both directories named", err)
	}
}

func TestEnsureHypervDefaultStagingDir_SystemVolume(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX modes stand in for the Windows DACL here; the lab covers Windows")
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// The agent's own ProgramData\Breeze exists and is not ours to check or
	// change: only backup-staging is made private.
	agentDir := filepath.Join(root, "ProgramData", "Breeze")
	if err := os.MkdirAll(agentDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(agentDir, 0o755); err != nil {
		t.Fatal(err)
	}
	dir := hypervDefaultStagingDir(root, true)
	if err := ensureHypervDefaultStagingDir(dir, true); err != nil {
		t.Fatalf("ensure: %v", err)
	}
	if fi, err := os.Stat(dir); err != nil || fi.Mode().Perm() != 0o700 {
		t.Fatalf("%s: %v %v, want mode 0700", dir, fi, err)
	}
	if fi, _ := os.Stat(agentDir); fi.Mode().Perm() != 0o755 {
		t.Fatalf("agent dir re-permissioned to %v", fi.Mode().Perm())
	}
}

func TestEnsureHypervDefaultStagingDir_ParentCreateFailure(t *testing.T) {
	prev := hypervEnsurePrivateDir
	t.Cleanup(func() { hypervEnsurePrivateDir = prev })
	var calls []string
	hypervEnsurePrivateDir = func(dir string) error {
		calls = append(calls, dir)
		return errors.New("access denied")
	}
	dir := hypervDefaultStagingDir(filepath.Join(t.TempDir(), "vol"), false)
	err := ensureHypervDefaultStagingDir(dir, false)
	if err == nil || !strings.Contains(err.Error(), "cannot create "+filepath.Dir(dir)) || len(calls) != 1 {
		t.Fatalf("err = %v calls = %v, want the Breeze folder's failure and no attempt on the staging dir", err, calls)
	}
}

// main.go's startup sweep reaches orphans in a default staging directory.
func TestSweepOrphanedHypervStagingAtStartup_CoversDefaultDirs(t *testing.T) {
	h := stubStagingHost(t, fakeStagingVolume{name: "D", free: gib, total: gib})
	orphan := filepath.Join(h.stagingDir("D"), "breeze-hyperv-9")
	mkPrivate(t, orphan)
	marker := filepath.Join(orphan, hypervStagingAliveMarker)
	if err := os.WriteFile(marker, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * hypervOrphanMinAge)
	if err := os.Chtimes(marker, old, old); err != nil {
		t.Fatal(err)
	}
	if n := sweepOrphanedHypervStagingAtStartup(""); n != 1 {
		t.Fatalf("removed %d, want 1", n)
	}
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("orphan on D still there: %v", err)
	}
}
