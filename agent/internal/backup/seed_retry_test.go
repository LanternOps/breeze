package backup

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type seedRetrySession struct {
	*checkpointSession
	calls int
}

func (p *seedRetrySession) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if filepath.Base(key) == "retry.gz" {
		p.calls++
		return providers.UploadDigest{}, &os.PathError{Op: "read", Path: local, Err: syscall.EIO}
	}
	return p.checkpointSession.UploadWithDigest(ctx, local, key)
}

func TestSeedTransientRetry(t *testing.T) {
	defer setUploadRetryDelayForTest(0)()
	m, p, root := checkpointManager(t)
	s := &seedRetrySession{checkpointSession: p}
	m.config.Provider = s
	createTempFile(t, root, "retry", "abcd")
	job, err := m.RunBackupContext(t.Context(), nil)
	if err != nil || job.Snapshot == nil {
		t.Fatal(err)
	}
	cov := job.Snapshot.Coverage
	if s.calls != 2 || len(cov.Outstanding) != 0 || !slices.Contains(cov.PendingRoots, root) {
		t.Fatalf("attempts %d pending %v outstanding %v", s.calls, cov.PendingRoots, cov.Outstanding)
	}
}

func retryDispatch(ctx context.Context) *seedDispatch {
	return &seedDispatch{work: ctx, seedAdmission: newSeedAdmission(&SeedBlock{}, nil, time.Now)}
}

func TestSeedTransientStreak(t *testing.T) {
	// Win32 ERROR_BAD_NETPATH (53) and ERROR_CLOUD_FILE_NETWORK_UNAVAILABLE (388)
	// must also retain the default retry on a Windows build.
	for _, cause := range []error{os.ErrPermission, syscall.Errno(32), syscall.Errno(33), syscall.Errno(winErrCloudFileAccessDenied), syscall.EIO, syscall.EMFILE, syscall.ENOMEM, syscall.ETIMEDOUT, syscall.EAGAIN, syscall.Errno(53), syscall.Errno(388)} {
		t.Run(cause.Error(), func(t *testing.T) {
			root, err := os.OpenRoot(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = root.Close() }()
			f := backupFile{sourcePath: "file", originalPath: "live"}
			for _, ordinal := range []int{1, 1, 2, 4, 5, 6} {
				crashes, err := openSeedCrashes(root)
				if err != nil {
					t.Fatal(err)
				}
				c := &seedCheckpoint{crashes: crashes, coverage: SeedCoverage{Ordinal: ordinal}, dispatch: retryDispatch(t.Context())}
				if err := c.settle(f, fileUploadOutcome{err: &os.PathError{Path: f.sourcePath, Err: cause}}); err != nil {
					t.Fatal(err)
				}
				got, err := crashes.reason("live")
				if closeErr := crashes.close(); closeErr != nil {
					t.Fatal(closeErr)
				}
				want := ""
				if ordinal == 6 {
					want = "unreadable"
				}
				if err != nil || got != want {
					t.Fatalf("slice %d reason %q want %q err %v", ordinal, got, want, err)
				}
			}
		})
	}
}

func TestSeedMidBatchSuspect(t *testing.T) {
	c := &seedCheckpoint{crashes: &seedCrashes{previous: map[string]bool{"b": true}}, dispatch: retryDispatch(t.Context())}
	var batch []fileDecision
	for _, name := range []string{"a", "b", "c"} {
		batch = append(batch, fileDecision{kind: slotUpload, file: backupFile{sourcePath: name, size: 1}})
	}
	for len(batch) > 0 {
		n, plan, err := c.nextSeedPlan(batch, nil, 3)
		if err != nil || n != 1 || len(plan) != 1 || plan[0].LocalPath != batch[0].file.sourcePath {
			t.Fatalf("n=%d plan=%v err=%v", n, plan, err)
		}
		batch = batch[n:]
	}
}

func TestSeedInterruptedSettlement(t *testing.T) {
	work, cancel := context.WithCancel(t.Context())
	cancel()
	root := t.TempDir()
	c := &seedCheckpoint{dispatch: retryDispatch(work), liveRoots: map[string]string{"path_0": root}, pendingSeen: map[string]struct{}{}}
	if err := c.settle(backupFile{snapshotPath: "path_0/inner/file"}, fileUploadOutcome{stopped: true}); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(c.coverage.PendingRoots, []string{filepath.Join(root, "inner")}) {
		t.Fatalf("pending %v", c.coverage.PendingRoots)
	}
}

func TestSeedVanishedSource(t *testing.T) {
	now := time.Unix(0, 0)
	c := progressCheckpoint(t, &now, &admissionSession{remaining: time.Hour})
	c.coverage.Ordinal = 1
	if err := c.settle(backupFile{sourcePath: "gone"}, fileUploadOutcome{err: &os.PathError{Path: "gone", Err: os.ErrNotExist}}); err != nil {
		t.Fatal(err)
	}
	if len(c.coverage.Outstanding) != 0 || c.crashes.size != 0 {
		t.Fatal("vanished source recorded", c.coverage.Outstanding)
	}
}

func TestSeedUploadFailureStreak(t *testing.T) {
	for _, cause := range []error{
		context.DeadlineExceeded,
		&os.PathError{Op: "write", Path: "destination", Err: os.ErrPermission},
		&os.PathError{Op: "open", Path: "destination", Err: os.ErrNotExist},
		syscall.EIO,
	} {
		t.Run(cause.Error(), func(t *testing.T) {
			now := time.Unix(0, 0)
			c := progressCheckpoint(t, &now, &admissionSession{remaining: time.Hour})
			f := backupFile{sourcePath: "source", originalPath: "live"}
			for _, ordinal := range []int{1, 1, 2, 4, 5, 6} {
				c.coverage.Ordinal = ordinal
				if err := c.settle(f, fileUploadOutcome{err: cause}); err != nil {
					t.Fatal(err)
				}
				want := int64(0)
				if ordinal == 6 {
					want = 1
				}
				if c.outstandingCount != want {
					t.Fatalf("slice %d outstanding %d want %d", ordinal, c.outstandingCount, want)
				}
			}
			if !slices.Equal(c.coverage.Outstanding, []SeedOutstanding{{Path: "live", Reason: "unreadable"}}) {
				t.Fatalf("outstanding %v", c.coverage.Outstanding)
			}
		})
	}
}

func TestSeedUploadFailureClosesSeries(t *testing.T) {
	defer SetUploadRetryDelaysForTest(0)()
	for _, tc := range []struct {
		name    string
		seeds   int
		recover bool
	}{
		{"seed and reconcile", 1, false},
		{"retry outstanding", 3, false},
		{"recovered at reconcile", 3, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newSeriesServer(t, 2)
			for i := range tc.seeds {
				snap := s.slice(t, 10, "deadline", "")
				if snap.CoverageKind != checkpointKind || len(snap.Files) != 1 || (len(snap.Coverage.Outstanding) > 0) != (i == 2) {
					t.Fatalf("seed %d: %+v", i+1, snap.Coverage)
				}
			}
			s.next.SliceKind = "reconcile"
			if tc.seeds == 1 {
				snap := s.slice(t, 10, "deadline", "")
				if snap.CoverageKind != checkpointKind || len(snap.Coverage.Outstanding) != 0 {
					t.Fatalf("second failure: %+v", snap.Coverage)
				}
			}
			mode := "deadline"
			if tc.recover {
				mode = ""
			}
			last := s.slice(t, 10, mode, "")
			if last.CoverageKind != "selection_complete" {
				t.Fatalf("did not close: %+v", last.Coverage)
			}
			if tc.recover {
				if len(last.Files) != 2 || len(last.Coverage.Outstanding) != 0 {
					t.Fatalf("retry: %+v", last.Coverage)
				}
				return
			}
			want := []SeedOutstanding{{Path: filepath.Join(s.root, "f001"), Reason: "unreadable"}}
			if !slices.Equal(last.Coverage.Outstanding, want) || len(last.Files) != 1 {
				t.Fatalf("closing snapshot: %+v", last.Coverage)
			}
		})
	}
}

func TestSeedReconcileRetryPlan(t *testing.T) {
	now := time.Unix(0, 0)
	c := progressCheckpoint(t, &now, &admissionSession{remaining: time.Hour})
	c.reconcile = &seedReconcile{}
	for _, reason := range []string{"unreadable", "too_large_for_session", "set_aside_after_crashes"} {
		if err := c.crashes.record(reason, reason); err != nil {
			t.Fatal(err)
		}
		d := fileDecision{kind: slotUpload, file: backupFile{sourcePath: reason, size: 1}}
		_, plan, err := c.nextSeedPlan([]fileDecision{d}, nil, 1)
		if err != nil {
			t.Fatal(err)
		}
		selected, err := c.selectFile(d)
		if err != nil || (len(plan) == 1) != selected || selected != (reason == "unreadable") {
			t.Fatalf("%s: plan %v, selected %v, err %v", reason, plan, selected, err)
		}
	}
}

func TestSeedRetryCrashOverridesUnreadable(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = root.Close() }()
	for i := range 4 {
		crashes, err := openSeedCrashes(root)
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			err = crashes.record("file", "unreadable")
		}
		if i < 3 && err == nil {
			err = crashes.begin("file")
		}
		reason, readErr := crashes.reason("file")
		if closeErr := crashes.close(); closeErr != nil || err != nil || readErr != nil {
			t.Fatal(closeErr, err, readErr)
		}
		// Put off after two crashes, with its earlier verdict, then given up.
		if want := []string{"unreadable", "unreadable", "unreadable", "set_aside_after_crashes"}[i]; reason != want {
			t.Fatalf("retry would keep crashing: reason %q", reason)
		}
	}
}
