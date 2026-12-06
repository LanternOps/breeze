package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// Strix findings on #13168: a private policy staging folder is not enough when
// an account can modify a folder above it (it can rename the staging folder and
// put its own, or a junction, in its place), and the remembered list must pass
// the writer's checks before any filesystem call is made on an entry.

// stubStagingRoot makes root the "drive root" for paths under it, so the
// parent-folder rule has a top to stop at off Windows.
func stubStagingRoot(t *testing.T, root string) {
	t.Helper()
	prev := hypervStagingRootOf
	t.Cleanup(func() { hypervStagingRootOf = prev })
	hypervStagingRootOf = func(dir string) string {
		if dir == root || strings.HasPrefix(dir, root+string(filepath.Separator)) {
			return root
		}
		return prev(dir)
	}
}

// recordLstat records every path the policy-location code inspects.
func recordLstat(t *testing.T) *[]string {
	t.Helper()
	var calls []string
	prev := hypervLstat
	t.Cleanup(func() { hypervLstat = prev })
	hypervLstat = func(name string) (os.FileInfo, error) {
		calls = append(calls, name)
		return prev(name)
	}
	return &calls
}

// writePolicyStagingState plants a remembered list as is.
func writePolicyStagingState(t *testing.T, path string, dirs ...string) {
	t.Helper()
	data, err := json.Marshal(dirs)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func mkdirMode(t *testing.T, dir string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, mode); err != nil {
		t.Fatal(err)
	}
}

func skipOnWindows(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX modes stand in for the Windows DACL here; the lab covers Windows")
	}
}

func TestExecHypervBackup_PolicyStagingDirUnderAnOpenParentIsRefused(t *testing.T) {
	skipOnWindows(t)
	for _, leafExists := range []bool{true, false} {
		t.Run(map[bool]string{true: "existing private folder", false: "missing folder"}[leafExists], func(t *testing.T) {
			stubPolicyStagingState(t)
			mgr := newDefaultStagingManager(t)
			rec := stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil, fakeExport(false))
			ensured := recordPolicyEnsure(t, nil)
			root := t.TempDir()
			stubStagingRoot(t, root)
			parent := filepath.Join(root, "Data")
			mkdirMode(t, parent, 0o777)
			policy := filepath.Join(parent, "Staging")
			if leafExists {
				mkdirMode(t, policy, 0o700)
			}

			result := execHypervBackup(context.Background(), policyBackupPayload(t, policy), mgr)

			if result.Success || rec.exportCalls != 0 || len(*ensured) != 0 {
				t.Fatalf("want a refusal before anything is created or exported, got success=%t exports=%d ensured=%v", result.Success, rec.exportCalls, *ensured)
			}
			for _, want := range []string{"the folder above it", `"` + parent + `"`, "is not private to SYSTEM and Administrators",
				"a folder directly under the drive root", "Staging location on this device's backup policy"} {
				if !strings.Contains(result.Stderr, want) {
					t.Fatalf("refusal %q does not mention %q", result.Stderr, want)
				}
			}
			if strings.Contains(result.Stderr, hypervStagingLowToken) {
				t.Fatalf("an open parent folder is a configuration problem: %q", result.Stderr)
			}
		})
	}
}

func TestExecHypervBackup_PolicyStagingDirUnderAParentThatIsALinkIsRefused(t *testing.T) {
	skipOnWindows(t)
	stubPolicyStagingState(t)
	mgr := newDefaultStagingManager(t)
	rec := stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil, fakeExport(false))
	recordPolicyEnsure(t, nil)
	root := t.TempDir()
	stubStagingRoot(t, root)
	elsewhere := privateTempDir(t)
	if err := os.Symlink(elsewhere, filepath.Join(root, "Data")); err != nil {
		t.Fatal(err)
	}
	policy := filepath.Join(root, "Data", "Staging")

	result := execHypervBackup(context.Background(), policyBackupPayload(t, policy), mgr)

	if result.Success || rec.exportCalls != 0 {
		t.Fatalf("want a refusal, got success=%t exports=%d", result.Success, rec.exportCalls)
	}
	if !strings.Contains(result.Stderr, `the folder above it, "`+filepath.Join(root, "Data")+`", is a link or reparse point`) {
		t.Fatalf("refusal %q does not name the linked parent", result.Stderr)
	}
}

// The drive root itself is not private on a real host and is not required to
// be: only folders between it and the staging folder are.
func TestExecHypervBackup_PolicyStagingDirDirectlyUnderTheRootIsAccepted(t *testing.T) {
	skipOnWindows(t)
	stubPolicyStagingState(t)
	mgr := newDefaultStagingManager(t)
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil, fakeExport(false))
	ensured := recordPolicyEnsure(t, nil)
	root := t.TempDir()
	mkdirMode(t, root, 0o777)
	stubStagingRoot(t, root)
	policy := filepath.Join(root, "BreezeStaging")

	result := execHypervBackup(context.Background(), policyBackupPayload(t, policy), mgr)

	if !result.Success {
		t.Fatalf("backup failed: %s", result.Stderr)
	}
	if !slices.Equal(*ensured, []string{policy}) {
		t.Fatalf("private dir creator called with %v, want exactly [%s]", *ensured, policy)
	}
}

func TestExecHypervBackup_PolicyStagingDirUnderAPrivateParentIsAccepted(t *testing.T) {
	skipOnWindows(t)
	stubPolicyStagingState(t)
	mgr := newDefaultStagingManager(t)
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil, fakeExport(false))
	recordPolicyEnsure(t, nil)
	root := t.TempDir()
	stubStagingRoot(t, root)
	mkdirMode(t, filepath.Join(root, "Data"), 0o700)
	policy := filepath.Join(root, "Data", "Staging")
	mkdirMode(t, policy, 0o700)

	if result := execHypervBackup(context.Background(), policyBackupPayload(t, policy), mgr); !result.Success {
		t.Fatalf("backup failed: %s", result.Stderr)
	}
}

func TestExecHypervBackup_MissingMultiLevelPolicyStagingDirIsCreatedPrivateAtEveryLevel(t *testing.T) {
	skipOnWindows(t)
	stubPolicyStagingState(t)
	mgr := newDefaultStagingManager(t)
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil, fakeExport(false))
	ensured := recordPolicyEnsure(t, nil)
	root := t.TempDir()
	stubStagingRoot(t, root)
	a := filepath.Join(root, "a")
	b := filepath.Join(a, "b")
	policy := filepath.Join(b, "Staging")

	result := execHypervBackup(context.Background(), policyBackupPayload(t, policy), mgr)

	if !result.Success {
		t.Fatalf("backup failed: %s", result.Stderr)
	}
	if !slices.Equal(*ensured, []string{a, b, policy}) {
		t.Fatalf("private dir creator called with %v, want each missing level top down: %v", *ensured, []string{a, b, policy})
	}
}

func TestHypervSweepBases_RememberedUNCEntryIsSkippedBeforeAnyFilesystemCall(t *testing.T) {
	statePath := stubPolicyStagingState(t)
	stubStagingHost(t)
	hypervFixedVolumes = func() ([]string, error) { return nil, os.ErrNotExist }
	good := privateTempDir(t)
	unc := `\\attacker\share\Staging`
	writePolicyStagingState(t, statePath, unc, good)
	lstats := recordLstat(t)

	bases := hypervSweepBases("")

	if slices.Contains(bases, unc) || !slices.Contains(bases, good) {
		t.Fatalf("sweep bases %q: want the valid remembered dir and never the UNC entry", bases)
	}
	// The seam must see the valid entry, or this test proves nothing.
	if !slices.Contains(*lstats, good) {
		t.Fatalf("the remembered dirs are not inspected through hypervLstat: %q", *lstats)
	}
	for _, p := range *lstats {
		if strings.HasPrefix(p, `\\`) {
			t.Fatalf("the UNC entry reached the filesystem: inspected %q", p)
		}
	}
}

func TestHypervSweepBases_RememberedEntryOnANonFixedDriveIsSkipped(t *testing.T) {
	statePath := stubPolicyStagingState(t)
	h := stubStagingHost(t, fakeStagingVolume{name: "R", free: gib, total: gib, notFixed: true})
	hypervFixedVolumes = func() ([]string, error) { return nil, os.ErrNotExist }
	prev := hypervStagingRootOf
	t.Cleanup(func() { hypervStagingRootOf = prev })
	hypervStagingRootOf = func(dir string) string { return h.volumeOf(dir) }
	removable := filepath.Join(h.root("R"), "Staging")
	mkdirMode(t, removable, 0o700)
	writePolicyStagingState(t, statePath, removable)
	lstats := recordLstat(t)

	if bases := hypervSweepBases(""); slices.Contains(bases, removable) {
		t.Fatalf("sweep bases %q include a remembered dir on a non-fixed drive", bases)
	}
	if slices.Contains(*lstats, removable) {
		t.Fatalf("the non-fixed entry reached the filesystem: %q", *lstats)
	}
}

func TestHypervSweepBases_RememberedEntryUnderAnOpenParentIsSkipped(t *testing.T) {
	skipOnWindows(t)
	statePath := stubPolicyStagingState(t)
	stubStagingHost(t)
	hypervFixedVolumes = func() ([]string, error) { return nil, os.ErrNotExist }
	root := t.TempDir()
	stubStagingRoot(t, root)
	parent := filepath.Join(root, "Data")
	mkdirMode(t, parent, 0o777)
	dir := filepath.Join(parent, "Staging")
	mkdirMode(t, dir, 0o700)
	writePolicyStagingState(t, statePath, dir)

	if bases := hypervSweepBases(""); slices.Contains(bases, dir) {
		t.Fatalf("sweep bases %q include a remembered dir whose parent other accounts can modify", bases)
	}
}
