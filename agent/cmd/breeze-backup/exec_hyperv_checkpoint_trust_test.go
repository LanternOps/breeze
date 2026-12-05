package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/hyperv"
)

// The checkpoint journal is what lets this SYSTEM helper delete a Hyper-V
// checkpoint and set a VM's checkpoint type. These tests pin that nothing in
// a state folder that is not private, and no state file that is not a
// regular file, is ever acted on; and that a journal entry alone never
// deletes a checkpoint that does not match it.

// plantedJournalFile is a valid journal naming a live checkpoint of jVMA. If
// it were trusted, recovery would delete jCPA and restore jVMA's type.
func plantedJournalFile(intent time.Time) string {
	return `{"version":1,"entries":[{"vmId":"` + jVMA + `","checkpointName":"` + jName(1) + `","checkpointId":"` + jCPA +
		`","originalCheckpointType":"Production","state":"live","intentAt":"` + intent.UTC().Format(time.RFC3339Nano) + `"}]}`
}

const (
	stateRefusalSuffix = "), so checkpoint backups are refused until it is. Remove the folder (it holds only checkpoint backup state) or restrict it to SYSTEM and Administrators; back this VM up with the export method meanwhile."
)

func stateRefusalPrefix(dir string) string {
	return "hyperv_checkpoint_unsupported: the agent's Hyper-V checkpoint state folder " + dir + " is not private to SYSTEM and Administrators ("
}

// assertStateRefusal checks stderr is the state-folder refusal for dir and
// that its reason mentions reasonHas.
func assertStateRefusal(t *testing.T, ok bool, stderr, dir, reasonHas string) {
	t.Helper()
	prefix := stateRefusalPrefix(dir)
	if ok || !strings.HasPrefix(stderr, prefix) || !strings.HasSuffix(stderr, stateRefusalSuffix) {
		t.Fatalf("got success=%v %q; want the state folder refusal for %s", ok, stderr, dir)
	}
	if reason := stderr[len(prefix) : len(stderr)-len(stateRefusalSuffix)]; !strings.Contains(reason, reasonHas) {
		t.Fatalf("refusal reason %q does not mention %q", reason, reasonHas)
	}
}

func assertNoHostCalls(t *testing.T, h *checkpointHost) {
	t.Helper()
	finds, deletes, restores := h.calls()
	if len(finds)+len(deletes)+len(restores) != 0 || h.mergeCalls != 0 {
		t.Fatalf("acted on an untrusted journal: finds %v deletes %v restores %v merges %d", finds, deletes, restores, h.mergeCalls)
	}
}

type untrustedStateCase struct {
	name     string
	unixOnly bool
	// reasonHas is a substring of the refusal's reason.
	reasonHas string
	// plant makes the state folder dir untrusted and returns a check that
	// what it planted was left exactly as it was.
	plant func(t *testing.T, dir string) func(t *testing.T)
}

func untrustedStateCases() []untrustedStateCase {
	return []untrustedStateCase{
		{
			name: "journal is a symlink", unixOnly: true, reasonHas: checkpointJournalFileName,
			plant: func(t *testing.T, dir string) func(t *testing.T) {
				target := filepath.Join(t.TempDir(), "elsewhere.json")
				content := plantedJournalFile(time.Now().Add(-time.Minute))
				if err := os.WriteFile(target, []byte(content), 0o600); err != nil {
					t.Fatal(err)
				}
				link := filepath.Join(dir, checkpointJournalFileName)
				if err := os.Symlink(target, link); err != nil {
					t.Fatal(err)
				}
				return func(t *testing.T) {
					if fi, err := os.Lstat(link); err != nil || fi.Mode()&os.ModeSymlink == 0 {
						t.Fatalf("the planted symlink was changed: %v %v", fi, err)
					}
					if b, _ := os.ReadFile(target); string(b) != content {
						t.Fatalf("the symlink's target was changed: %s", b)
					}
				}
			},
		},
		{
			name: "journal is a directory", reasonHas: checkpointJournalFileName,
			plant: func(t *testing.T, dir string) func(t *testing.T) {
				p := filepath.Join(dir, checkpointJournalFileName)
				if err := os.Mkdir(p, 0o700); err != nil {
					t.Fatal(err)
				}
				return func(t *testing.T) {
					if fi, err := os.Lstat(p); err != nil || !fi.IsDir() {
						t.Fatalf("the directory at the journal path was changed: %v %v", fi, err)
					}
				}
			},
		},
		{
			name: "folder is open to every account", unixOnly: true, reasonHas: "",
			plant: func(t *testing.T, dir string) func(t *testing.T) {
				content := plantedJournalFile(time.Now().Add(-time.Minute))
				p := filepath.Join(dir, checkpointJournalFileName)
				if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(dir, 0o777); err != nil {
					t.Fatal(err)
				}
				return func(t *testing.T) {
					fi, err := os.Stat(dir)
					if err != nil {
						t.Fatal(err)
					}
					if perm := fi.Mode().Perm(); perm != 0o777 {
						t.Fatalf("the agent changed the folder's mode to %o; it must leave it as found", perm)
					}
					if b, _ := os.ReadFile(p); string(b) != content {
						t.Fatalf("the planted journal was changed: %s", b)
					}
				}
			},
		},
	}
}

// Start-up recovery acts on nothing in an untrusted state folder: no
// lookup, delete, type restore or merge check, no retrier, and one Error
// naming the folder and why.
func TestStartupCheckpointRecovery_UntrustedStateActsOnNothing(t *testing.T) {
	for _, tc := range untrustedStateCases() {
		t.Run(tc.name, func(t *testing.T) {
			if tc.unixOnly && runtime.GOOS == "windows" {
				t.Skip("covered on Windows by internal/backup's TrustedStateDir tests")
			}
			h := &checkpointHost{checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: jName(1), created: time.Now()}}}
			dir := installCheckpointHost(t, h)
			untouched := tc.plant(t, dir)

			log, buf := bufferLogger()
			// A retrier that started would still be listed as active.
			r := newCheckpointCleanupRetrier(time.Hour, time.Hour)
			recoverHypervCheckpointsAtStartup(context.Background(), log, r)
			r.mu.Lock()
			active := len(r.active)
			r.mu.Unlock()
			if active != 0 {
				t.Fatalf("%d retriers were started for an untrusted journal", active)
			}
			assertNoHostCalls(t, h)
			if len(h.checkpoints) != 1 {
				t.Fatalf("the checkpoint was deleted: %+v", h.checkpoints)
			}
			out := buf.String()
			if n := strings.Count(out, "level=ERROR"); n != 1 {
				t.Fatalf("want exactly one Error, got %d:\n%s", n, out)
			}
			if !strings.Contains(out, "Hyper-V checkpoint state folder is not private") || !strings.Contains(out, dir) || !strings.Contains(out, "reason=") {
				t.Fatalf("the Error does not name the folder and the reason:\n%s", out)
			}
			untouched(t)
		})
	}
}

// A checkpoint backup is refused, before the VM is probed or locked, when
// the state folder or the journal cannot be trusted; what was planted is
// left as it was.
func TestExecHypervCheckpointBackup_UntrustedStateRefusesBeforeProbing(t *testing.T) {
	for _, tc := range untrustedStateCases() {
		t.Run(tc.name, func(t *testing.T) {
			if tc.unixOnly && runtime.GOOS == "windows" {
				t.Skip("covered on Windows by internal/backup's TrustedStateDir tests")
			}
			h := newCPHarness(t)
			dir := hypervCheckpointStateDir()
			untouched := tc.plant(t, dir)
			ok, _, stderr := h.run(context.Background(), nil)
			assertStateRefusal(t, ok, stderr, dir, tc.reasonHas)
			if h.probes != 0 || h.createCount() != 0 {
				t.Fatalf("the refused run probed (%d) or created (%d)", h.probes, h.createCount())
			}
			assertNoHostCalls(t, h.host)
			h.assertNoExport()
			untouched(t)
		})
	}
}

// The retrier acts on nothing once the state folder stops being private: no
// host call, and one Error naming the folder instead of a retry every
// interval.
func TestCheckpointCleanupRetrier_UntrustedStateActsOnNothing(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("covered on Windows by internal/backup's TrustedStateDir tests")
	}
	logs := captureLog(t)
	h := &checkpointHost{checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: jName(1), created: time.Now()}}}
	dir := installCheckpointHost(t, h)
	mustPut(t, checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateLive, IntentAt: time.Now()})
	if err := os.Chmod(dir, 0o777); err != nil {
		t.Fatal(err)
	}
	r := newCheckpointCleanupRetrier(5*time.Millisecond, 200*time.Millisecond)
	r.start(context.Background(), jVMA)
	r.wait()
	assertNoHostCalls(t, h)
	out := logs.String()
	if n := strings.Count(out, "level=ERROR"); n != 1 || !strings.Contains(out, "checkpoint state folder is not private") || !strings.Contains(out, dir) {
		t.Fatalf("want one Error naming the folder, got %d:\n%s", n, out)
	}
	if strings.Contains(out, "will retry") {
		t.Fatalf("the retrier kept retrying against an untrusted folder:\n%s", out)
	}
}

// A missing state folder is created private, and the run proceeds.
func TestExecHypervCheckpointBackup_MissingStateFolderIsCreatedPrivate(t *testing.T) {
	h := newCPHarness(t)
	missing := filepath.Join(t.TempDir(), "data", "backup", "hyperv-checkpoints")
	hypervCheckpointStateDir = func() string { return missing } // installCheckpointHost puts the seam back
	ok, _, stderr := h.run(context.Background(), nil)
	if !ok {
		t.Fatalf("run with a missing state folder: %s", stderr)
	}
	fi, err := os.Lstat(missing)
	if err != nil || !fi.IsDir() {
		t.Fatalf("state folder not created: %v %v", fi, err)
	}
	if runtime.GOOS != "windows" {
		if perm := fi.Mode().Perm(); perm != 0o700 {
			t.Fatalf("state folder mode = %o, want 0700", perm)
		}
	}
	if entries := h.journal(); len(entries) != 0 {
		t.Fatalf("journal left: %+v", entries)
	}
}

// A VM lock path that is not a regular file refuses the run with the state
// folder copy; the link or directory is neither followed nor removed.
func TestExecHypervCheckpointBackup_UntrustedVMLockRefusesTheRun(t *testing.T) {
	for _, tc := range []struct {
		name     string
		unixOnly bool
		plant    func(t *testing.T, lock string) func(t *testing.T)
	}{
		{"symlink", true, func(t *testing.T, lock string) func(t *testing.T) {
			target := filepath.Join(t.TempDir(), "elsewhere")
			if err := os.WriteFile(target, []byte("keep"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, lock); err != nil {
				t.Fatal(err)
			}
			return func(t *testing.T) {
				if fi, err := os.Lstat(lock); err != nil || fi.Mode()&os.ModeSymlink == 0 {
					t.Fatalf("the lock symlink was changed: %v %v", fi, err)
				}
				if b, _ := os.ReadFile(target); string(b) != "keep" {
					t.Fatalf("the lock symlink's target was touched: %q", b)
				}
			}
		}},
		{"directory", false, func(t *testing.T, lock string) func(t *testing.T) {
			if err := os.Mkdir(lock, 0o700); err != nil {
				t.Fatal(err)
			}
			return func(t *testing.T) {
				if fi, err := os.Lstat(lock); err != nil || !fi.IsDir() {
					t.Fatalf("the directory at the lock path was changed: %v %v", fi, err)
				}
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.unixOnly && runtime.GOOS == "windows" {
				t.Skip("creating a symlink needs a privilege CI may not hold")
			}
			h := newCPHarness(t)
			untouched := tc.plant(t, hypervVMLockPath(cpVMID))
			ok, _, stderr := h.run(context.Background(), nil)
			assertStateRefusal(t, ok, stderr, hypervCheckpointStateDir(), hypervVMLockFileName(cpVMID))
			if h.createCount() != 0 {
				t.Fatalf("a checkpoint was created (%d)", h.createCount())
			}
			untouched(t)
		})
	}
}

// A journaled GUID whose live checkpoint does not match the entry (another
// name, created before the intent, another VM) is not deleted: it is the
// not-provable outcome, the checkpoint and the entry stay, and no retrier is
// started. 30 s before the intent is within the clock tolerance: ours.
func TestRecoverCheckpointEntry_GUIDOfACheckpointThatIsNotOursIsPreserved(t *testing.T) {
	intent := time.Now().Add(-10 * time.Minute).UTC()
	for _, tc := range []struct {
		name     string
		cp       stubCheckpoint
		mismatch string
	}{
		{"another name", stubCheckpoint{vmID: jVMA, id: jCPA, name: jName(9), created: intent}, "name"},
		{"created before the intent", stubCheckpoint{vmID: jVMA, id: jCPA, name: jName(1), created: intent.Add(-2 * time.Minute)}, "creationTime"},
		{"another VM", stubCheckpoint{vmID: jVMB, id: jCPA, name: jName(1), created: intent}, "vm"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := &checkpointHost{checkpoints: []stubCheckpoint{tc.cp}}
			installCheckpointHost(t, h)
			prev := checkpointCleanupRetries
			r := newCheckpointCleanupRetrier(time.Hour, time.Hour)
			checkpointCleanupRetries = r
			t.Cleanup(func() { checkpointCleanupRetries = prev })
			e := checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateLive, IntentAt: intent}
			mustPut(t, e)

			err := recoverCheckpointEntry(context.Background(), e)
			np, ok := errors.AsType[*checkpointNotProvableError](err)
			if !ok {
				t.Fatalf("recover = %v; want the not-provable outcome", err)
			}
			if want := (&hyperv.CheckpointNotOursError{Mismatch: tc.mismatch}).Reason(); np.Why != want {
				t.Fatalf("why = %q, want %q", np.Why, want)
			}
			if len(h.checkpoints) != 1 {
				t.Fatalf("the checkpoint was deleted: %+v", h.checkpoints)
			}
			got, found, err := journalGet(jVMA)
			if err != nil || !found || got.CheckpointID != jCPA {
				t.Fatalf("entry not kept: %+v found=%v err=%v", got, found, err)
			}
			r.mu.Lock()
			active := len(r.active)
			r.mu.Unlock()
			if active != 0 || h.mergeCalls != 0 {
				t.Fatalf("retriers %d, merge checks %d; want none", active, h.mergeCalls)
			}
		})
	}
	t.Run("within the clock tolerance", func(t *testing.T) {
		h := &checkpointHost{checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: jName(1), created: intent.Add(-30 * time.Second)}}}
		installCheckpointHost(t, h)
		e := checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateLive, IntentAt: intent}
		mustPut(t, e)
		if err := recoverCheckpointEntry(context.Background(), e); err != nil {
			t.Fatalf("recover: %v", err)
		}
		if len(h.checkpoints) != 0 {
			t.Fatal("a checkpoint created within the tolerance was not deleted")
		}
	})
}

// A run refused by a leftover whose journaled GUID is not ours gives the
// not-provable copy and starts no retrier.
func TestExecHypervCheckpointBackup_LeftoverWhoseGUIDIsNotOursRefusesWithoutRetrier(t *testing.T) {
	h := newCPHarness(t)
	intent := time.Now().Add(-10 * time.Minute).UTC()
	h.host.checkpoints = []stubCheckpoint{{vmID: cpVMID, id: cpID2, name: jName(9), created: intent}}
	mustPut(t, checkpointJournalEntry{VMID: cpVMID, VMName: checkpointTestVM, CheckpointName: jName(1), CheckpointID: cpID2, State: checkpointStateLive, IntentAt: intent})
	ok, _, stderr := h.run(context.Background(), nil)
	want := fmt.Sprintf(checkpointLeftoverNotProvable, jName(1), checkpointTestVM, (&hyperv.CheckpointNotOursError{Mismatch: "name"}).Reason())
	if ok || stderr != want {
		t.Fatalf("got success=%v %q\nwant %q", ok, stderr, want)
	}
	h.retrier.wait()
	if _, deletes, _ := h.host.calls(); len(deletes) != 1 {
		t.Fatalf("delete attempts %v; want only the run's own (no retrier)", deletes)
	}
	if len(h.host.checkpoints) != 1 || h.createCount() != 0 {
		t.Fatalf("checkpoints %+v, creates %d", h.host.checkpoints, h.createCount())
	}
}

// The run's own cleanup (here after an unconfirmed IsSaved) leaves a
// checkpoint whose creation time Hyper-V reports before the intent: the
// not-provable copy, the entry kept, no retrier.
func TestExecHypervCheckpointBackup_CleanupOfACheckpointThatIsNotOursLeavesItInPlace(t *testing.T) {
	h := newCPHarness(t)
	h.createFn = func(r hyperv.CheckpointRequest, _ int) (hyperv.CreatedCheckpoint, error) {
		early := time.Now().Add(-time.Hour).UTC()
		h.host.mu.Lock()
		h.host.checkpoints = append(h.host.checkpoints, stubCheckpoint{vmID: r.VMID, id: cpID1, name: r.Name, created: early})
		h.host.mu.Unlock()
		return hyperv.CreatedCheckpoint{CheckpointID: cpID1, Name: r.Name, OriginalCheckpointType: "Production", LiveDiskPaths: h.live, CreationTime: early}, nil
	}
	ok, _, stderr := h.run(context.Background(), nil)
	name := h.firstName()
	if ok || !strings.Contains(stderr, fmt.Sprintf("The backup checkpoint %q was left in place (", name)) {
		t.Fatalf("got success=%v %q; want the left-in-place copy", ok, stderr)
	}
	h.retrier.wait()
	if _, deletes, _ := h.host.calls(); len(deletes) != 1 {
		t.Fatalf("delete attempts %v; want only the cleanup's own (no retrier)", deletes)
	}
	if len(h.host.checkpoints) != 1 {
		t.Fatalf("the checkpoint was deleted: %+v", h.host.checkpoints)
	}
	if entries := h.journal(); len(entries) != 1 || entries[0].CheckpointID != cpID1 {
		t.Fatalf("journal = %+v; want the entry kept with its GUID", entries)
	}
}

// Only the four canonical checkpoint types are a valid
// OriginalCheckpointType; any other value makes the entry invalid.
func TestValidateCheckpointJournalEntry_OriginalCheckpointTypeIsOneOfFour(t *testing.T) {
	base := checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateLive, IntentAt: time.Now()}
	for _, ok := range []string{"", "Disabled", "Production", "ProductionOnly", "Standard"} {
		e := base
		e.OriginalCheckpointType = ok
		if err := validateCheckpointJournalEntry(e); err != nil {
			t.Fatalf("%q: %v", ok, err)
		}
	}
	for _, bad := range []string{"production", "STANDARD", "Other", "Production; Remove-VM", " Standard"} {
		e := base
		e.OriginalCheckpointType = bad
		if err := validateCheckpointJournalEntry(e); err == nil {
			t.Fatalf("%q: want an invalid entry", bad)
		}
	}
}

// The export method never touches the checkpoint state folder: it is not
// created when missing, and an open one neither refuses the export nor has
// its permissions changed.
func TestExecHypervBackup_ExportNeverTouchesTheCheckpointStateFolder(t *testing.T) {
	runExport := func(t *testing.T, h *cpHarness) {
		t.Helper()
		stubHypervSeams(t, func(string) (int64, error) { return gib, nil }, constFree(100*gib), nil, fakeExport(false))
		res := execHypervBackup(context.Background(), cpPayload(t, map[string]any{"backupMethod": "export"}), h.manager(attestTestAgentID))
		if !res.Success {
			t.Fatalf("export: %s", res.Stderr)
		}
	}
	t.Run("missing folder", func(t *testing.T) {
		h := newCPHarness(t)
		missing := filepath.Join(t.TempDir(), "hyperv-checkpoints")
		hypervCheckpointStateDir = func() string { return missing }
		runExport(t, h)
		if _, err := os.Lstat(missing); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("the export created the checkpoint state folder: %v", err)
		}
	})
	t.Run("open folder", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("mode bits only")
		}
		h := newCPHarness(t)
		dir := hypervCheckpointStateDir()
		if err := os.Chmod(dir, 0o777); err != nil {
			t.Fatal(err)
		}
		runExport(t, h)
		if fi, err := os.Stat(dir); err != nil || fi.Mode().Perm() != 0o777 {
			t.Fatalf("the export changed the state folder: %v %v", fi, err)
		}
	})
}
