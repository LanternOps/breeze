package backup

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

func TestStreamSpoolProjection(t *testing.T) {
	for _, tc := range []struct{ previous, base, journal uint64 }{
		{}, {1, 0, 0}, {0, 1, 0}, {1, 0, 1000}, {50, 3, 3000},
		{0, 0, math.MaxUint64/2 + 1}, {math.MaxUint64 / 2000, 0, 0}, {0, math.MaxUint64 / 2700, 0},
	} {
		got := projectStreamSpool(tc.previous, tc.base, tc.journal)
		if max(tc.previous, tc.base, tc.journal) > math.MaxUint64/3000 {
			if got != math.MaxUint64 {
				t.Errorf("projection wrapped for %+v: %d", tc, got)
			}
			continue
		}
		// Walk, keyed walk, decisions including metadata, claim pairs,
		// overlap slots, manifest, plus a merged copy of the decisions.
		decision := uint64(260 + 128)
		if tc.base != 0 {
			decision += 600
		}
		if tc.journal != 0 {
			decision += 960
		}
		minimum := max(tc.previous, tc.base)*(260+260+2*decision+33+9+600) + tc.base*(600+2*600) + 2*tc.journal
		if got < minimum || minimum == 0 && got != 0 {
			t.Errorf("projection for %+v: %d, minimum %d", tc, got, minimum)
		}
	}
}

// Fail each write in turn on the same small, fully spilled pass. One entry
// matches the journal and the base; the second forces an upload claim.
func TestStreamSpoolDiskFull(t *testing.T) {
	for fail := 0; ; fail++ {
		staging := t.TempDir()
		journal := filepath.Join(staging, "journal")
		if err := os.WriteFile(journal, corpusJournals(t, 42)["verified"], 0600); err != nil {
			t.Fatal(err)
		}
		calls := 0
		var run string
		free := func(dir string) (uint64, uint64, error) {
			run = dir
			calls++
			if calls == fail {
				return 42, 1 << 32, nil
			}
			return 1 << 32, 1 << 32, nil
		}
		err := exerciseStreamSpools(t, staging, journal, free)
		if _, statErr := os.Stat(run); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("write %d left run behind: %v", fail, statErr)
		}
		if _, readErr := readJournal(journal); readErr != nil {
			t.Fatalf("write %d left unusable journal: %v", fail, readErr)
		}
		if fail == 0 || calls < fail {
			if err != nil || calls < 10 {
				t.Fatalf("uninterrupted pass: %d writes, %v", calls, err)
			}
			if fail > 0 {
				break
			}
			continue
		}
		if !errors.Is(err, extsort.ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: "+run+" needs ") ||
			!strings.Contains(err.Error(), "42 bytes free; nothing was published and the next run resumes") {
			t.Fatalf("write %d: %v", fail, err)
		}
	}
}

func exerciseStreamSpools(t *testing.T, staging, journal string, free extsort.FreeSpace) (err error) {
	s, err := openFileSpool(staging, 0, free)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			err = s.spoolError(fmt.Errorf("pass failed: %w", err))
		}
		err = errors.Join(err, s.Close())
	}()
	j, _, err := openSpoolingJournal(testJournalPath(t, journal), "corpus", time.Hour, s, 1)
	if err != nil {
		return err
	}
	defer j.Abandon()
	builder := s.baseOptions(1).builder()
	builder.keep(&SnapshotFile{SourcePath: "a", BackupPath: "old"})
	base, _, err := builder.finish(&Snapshot{ID: "base"}, "", nil)
	if err != nil {
		return err
	}
	defer closeDecisionTest(t, base)
	walk := newWalkSink(s.Dir, 1)
	defer closeDecisionTest(t, walk.sorted)
	for i, name := range []string{"a", "b", "a"} {
		if err := walk.add(backupFile{sourcePath: name, snapshotPath: fmt.Sprintf("%d/%s", i, name), size: 8}); err != nil {
			return err
		}
	}
	pass := streamPass{dir: s.Dir, workspace: s, budget: 1, id: j.snapshotID, provider: newMockProvider(), journal: j}
	decisions, err := pass.join(t.Context(), walk, base)
	if err != nil {
		return err
	}
	defer closeDecisionTest(t, decisions)
	f, err := s.createManifestSpool()
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	snap := &Snapshot{ID: j.snapshotID}
	sink, err := newManifestSink(f, snap)
	if err != nil {
		return err
	}
	if err := decisions.emit(t.Context(), func(d fileDecision) error {
		return sink.Append(SnapshotFile{SourcePath: d.file.sourcePath, BackupPath: d.key})
	}); err != nil {
		return err
	}
	if err := sink.Finish(snap); err != nil {
		return err
	}
	// Also cover the listing comparison and both history sorts, which
	// only write on a failed confirmation.
	key := "snapshots/" + j.snapshotID + "/files/a"
	scan := func(visit func(int, SnapshotFile) error) error {
		return visit(0, SnapshotFile{SourcePath: "a", BackupPath: key})
	}
	if err := decisions.verifier.confirmReplayFiles([]string{key}, j.snapshotID, 1, scan); err != nil {
		return err
	}
	return decisions.verifier.recordMissingReplay(scan, taintedOrdinals{1})
}

func TestStreamSpoolWriteString(t *testing.T) {
	full := false
	s, err := openFileSpool(t.TempDir(), 0, func(string) (uint64, uint64, error) {
		if full {
			return 42, 1 << 32, nil
		}
		return 1 << 32, 1 << 32, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, s)
	f, err := s.createManifestSpool()
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, f)
	full = true
	if _, err := io.WriteString(f, "manifest"); !errors.Is(err, extsort.ErrDiskFull) {
		t.Fatalf("write bypassed spool check: %v", err)
	}
}

func TestStreamSpoolWrappedError(t *testing.T) {
	s := &fileSpool{path: t.TempDir()}
	want := extsort.CheckSpace(s.path, 7, func(string) (uint64, uint64, error) { return 0, 1 << 32, nil })
	got := s.spoolError(fmt.Errorf("stage: %w", want))
	if got.Error() != want.Error() || !errors.Is(got, want) {
		t.Fatalf("expected just the operator message, got %v", got)
	}
}

type fullManifestFile struct {
	io.WriteCloser
	onClose bool
	err     error
}

func (f fullManifestFile) Write(b []byte) (int, error) {
	if f.onClose {
		return f.WriteCloser.Write(b)
	}
	return 0, f.err
}

func (f fullManifestFile) Close() error {
	err := f.WriteCloser.Close()
	if f.onClose {
		return errors.Join(f.err, err)
	}
	return err
}

// A successful space check cannot protect against another process filling
// the disk, or a filesystem that only reports the failure on close.
func TestStreamSpoolManifestENOSPC(t *testing.T) {
	noSpace := syscall.ENOSPC
	if runtime.GOOS == "windows" {
		noSpace = syscall.Errno(112) // ERROR_DISK_FULL
	}
	for _, onClose := range []bool{false, true} {
		s, err := openFileSpool(t.TempDir(), 0, func(string) (uint64, uint64, error) { return 1 << 32, 1 << 32, nil })
		if err != nil {
			t.Fatal(err)
		}
		f, err := s.createManifestSpool()
		if err != nil {
			closeDecisionTest(t, s)
			t.Fatal(err)
		}
		f.file = fullManifestFile{WriteCloser: f.file, onClose: onClose, err: noSpace}
		_, writeErr := f.Write([]byte("manifest"))
		err = errors.Join(writeErr, f.Close())
		closeDecisionTest(t, s)
		if !errors.Is(err, noSpace) || !errors.Is(err, extsort.ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: "+s.path+" needs 8 bytes") {
			t.Errorf("onClose %v: %v", onClose, err)
		}
		if _, statErr := os.Stat(s.path); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("manifest survived: %v", statErr)
		}
	}
}

// A downloaded base has been decoded and its staging files removed by
// preflight. Only its keyed sort belongs in the workspace projection.
func TestStreamProjectionSplit(t *testing.T) {
	forceSplitVolumes(t)
	const reserve = (1 << 34) / 50
	var tempChecks int
	s := fileSpool{path: t.TempDir(), free: func(dir string) (uint64, uint64, error) {
		if dir == os.TempDir() {
			tempChecks++
			return reserve + 601, 1 << 34, nil
		}
		// One base row and one decision with a base, without either staging
		// copy or the private publication file, fit within 5,000 bytes.
		return reserve + 5000, 1 << 34, nil
	}}
	if err := s.checkProjection(1, 1, 0, 0); err != nil || tempChecks != 1 {
		t.Fatalf("temp checks %d: %v", tempChecks, err)
	}
}

func TestStreamWorkspaceProbeFull(t *testing.T) {
	if !extsort.IsFull(syscall.ENOSPC) {
		t.Skip("platform uses a different disk full code")
	}
	old := fileSpoolFreeSpace
	defer func() { fileSpoolFreeSpace = old }()
	fileSpoolFreeSpace = func(string) (uint64, uint64, error) { return 0, 0, syscall.ENOSPC }
	m := NewBackupManager(BackupConfig{Provider: newMockProvider(), Paths: []string{createTempFile(t, t.TempDir(), "a", "a")}, StagingDir: t.TempDir()})
	job, err := runStreamingBackup(t.Context(), m, nil, 1, func(*BackupJob, error, ResultFileIndex) {})
	if job.Status != jobStatusCompleted || err != nil || len(job.Snapshot.Files) != 1 {
		t.Fatalf("status=%s err=%v", job.Status, err)
	}
}

func forceSplitVolumes(t *testing.T) {
	old := spoolVolume
	t.Cleanup(func() { spoolVolume = old })
	spoolVolume = func(dir string) (string, error) {
		if dir == os.TempDir() {
			return "temp", nil
		}
		return "workspace", nil
	}
}

func TestCombinedProjection(t *testing.T) {
	const reserve = 1 << 30
	workspace, temp := streamSpoolVolumes(1, 1, 0)
	s := fileSpool{path: t.TempDir(), free: func(string) (uint64, uint64, error) { return reserve + workspace + temp - 1, 4 << 40, nil }}
	if err := s.checkProjection(1, 1, 0, 0); !errors.Is(err, extsort.ErrDiskFull) {
		t.Fatalf("shared volume: %v", err)
	}
}

type checkpointFull struct{ err error }

func (w checkpointFull) Write([]byte) (int, error) { return 0, w.err }

func TestStreamCheckpointFull(t *testing.T) {
	codes := []syscall.Errno{syscall.ENOSPC, syscall.EDQUOT}
	if runtime.GOOS == "windows" {
		codes = []syscall.Errno{112, 1295}
	}
	for _, code := range codes {
		t.Run(fmt.Sprint(uintptr(code)), func(t *testing.T) {
			stage := t.TempDir()
			w, err := openWalkSpool(stage, 0)
			if err != nil {
				t.Fatal(err)
			}
			name := filepath.Join(stage, "journal")
			p := newMockProvider()
			func() {
				defer closeDecisionTest(t, w)
				j, _, err := openSpoolingJournal(testJournalPath(t, name), "test", time.Hour, w, 1)
				if err != nil {
					t.Fatal(err)
				}
				j.writer = bufio.NewWriter(checkpointFull{code})
				walk := newWalkSink(w.Dir, 1)
				defer closeDecisionTest(t, walk.sorted)
				f := settledFile(t, t.TempDir(), "src", "data")
				if err := walk.add(backupFile{sourcePath: f, snapshotPath: "file", size: 4}); err != nil {
					t.Fatal(err)
				}
				var result streamResult
				_, err = createStreamingSnapshot(t.Context(), w, streamPass{provider: p, journal: j}, walk, nil, nil, nil, &result)
				if result.reader != nil {
					defer closeDecisionTest(t, result.reader)
				}
				if !errors.Is(err, extsort.ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: ") || countManifestUploads(p) != 0 {
					t.Errorf("checkpoint error: %v, published %d", err, countManifestUploads(p))
				}
			}()
			if _, err := readJournal(name); err != nil {
				t.Error(err)
			}
			if _, err := os.Stat(w.path); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("workspace survived: %v", err)
			}
		})
	}
}
