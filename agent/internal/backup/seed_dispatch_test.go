package backup

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

func TestSliceOrder(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	for _, seed := range []bool{false, true} {
		m, p, root := checkpointManager(t)
		if !seed {
			m.config.Seed = nil
		}
		profile := filepath.Join(root, "users", "someone")
		if err := os.MkdirAll(profile, 0700); err != nil {
			t.Fatal(err)
		}
		createTempFile(t, profile, "z", "longer")
		createTempFile(t, root, "tiny", "a")
		if _, err := m.RunBackupContext(t.Context(), nil); err != nil {
			t.Fatal(err)
		}
		var names []string
		for _, key := range p.uploadedKeys() {
			if strings.Contains(key, "/files/") {
				names = append(names, strings.TrimSuffix(filepath.Base(key), ".gz"))
			}
		}
		want := "new tiny z"
		if seed {
			want = "z tiny new"
			// The Windows temp folder is inside C:\Users, so every file here
			// belongs to a profile and only the size counts.
			if runtime.GOOS == "windows" && strings.Contains(strings.ToLower(root), `\users\`) {
				want = "tiny new z"
			}
		}
		if strings.Join(names, " ") != want {
			t.Errorf("seed=%v got %v want %s", seed, names, want)
		}
	}
}

func TestSliceTinyWindow(t *testing.T) {
	m, p, _ := checkpointManager(t)
	end := time.Now().Add(4 * time.Second)
	m.config.Seed.Block.WindowClosesAt = &end
	job, err := m.RunBackupContext(t.Context(), nil)
	if err != nil || job.Snapshot != nil || p.published.Load() || p.puts.Load() != 0 {
		t.Fatal("short slice published", err)
	}
}

type sliceInterrupted struct {
	*checkpointSession
	stop func()
}

func (p *sliceInterrupted) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if strings.Contains(key, "/files/") && p.puts.Load() == 1 {
		if p.stop != nil {
			p.stop()
		}
		select {
		case <-ctx.Done():
			return providers.UploadDigest{}, ctx.Err()
		case <-time.After(time.Minute):
		}
	}
	return p.checkpointSession.UploadWithDigest(ctx, local, key)
}
func TestSliceDeadline(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	synctest.Test(t, func(t *testing.T) {
		m, p, root := checkpointManager(t)
		createTempFile(t, root, "second", "more")
		m.config.Provider = &sliceInterrupted{checkpointSession: p}
		m.config.Seed.Block.SliceMaxSeconds = 20
		start := time.Now()
		job, err := m.RunBackupContext(t.Context(), nil)
		if err != nil || job.seedStopReason != "hard_stop" || job.FilesBackedUp != 1 || !p.published.Load() || time.Since(start) != 20*time.Second {
			t.Errorf("elapsed=%v job=%+v err=%v", time.Since(start), job, err)
		}
	})
}

func TestSliceStopPublish(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	synctest.Test(t, func(t *testing.T) {
		m, p, root := checkpointManager(t)
		createTempFile(t, root, "second", "more")
		s := &sliceInterrupted{checkpointSession: p}
		m.config.Provider = s
		m.config.Seed.Block.StopPublishSeconds = 15
		start := time.Now()
		ctx := WithSeedStop(t.Context(), func(request func()) func() { s.stop = request; return func() {} })
		job, err := m.RunBackupContext(ctx, nil)
		if err != nil || job.seedStopReason != "stop_requested" || job.FilesBackedUp != 1 || !manifestPublished(p.fakeIssuer, p.id) || time.Since(start) > 15*time.Second {
			t.Errorf("elapsed=%v job=%+v err=%v", time.Since(start), job, err)
		}
	})
}

func TestSliceUnrepresentable(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("requires raw Linux filename bytes")
	}
	m, p, root := checkpointManager(t)
	if err := os.WriteFile(filepath.Join(root, "bad-\xff"), nil, 0600); err != nil {
		t.Skip(err)
	}
	job, err := m.RunBackupContext(t.Context(), nil)
	if err != nil || p.puts.Load() != 1 || len(job.Snapshot.Coverage.Outstanding) != 1 {
		t.Fatal("unrepresentable name was not set aside", err)
	}
}

func TestSliceMissingInventoryFile(t *testing.T) {
	m, p, root := checkpointManager(t)
	missing := createTempFile(t, root, "missing", "data")
	run := &streamRun{budget: 256, seedVisit: func(r seedinventory.Record) error {
		if r.Path == "path_0/missing" {
			return os.Remove(missing)
		}
		return nil
	}}
	job, err := m.runWithPass(t.Context(), nil, run)
	if err != nil {
		t.Fatal(err)
	}
	want := SeedOutstanding{Path: missing, Reason: "unreadable"}
	if got := job.Snapshot.Coverage.Outstanding; len(got) != 1 || got[0] != want {
		t.Fatalf("missing file not recorded: %+v", got)
	}
	createTempFile(t, root, "missing", "data")
	base := p.id
	p.id = brokeredJournalID
	att := attestationOfStored(t, p.backing, base)
	m.config.BaseSnapshotID = &base
	m.config.BaseAttestation = att
	block := m.config.Seed.Block
	block.BaseSnapshotID = &base
	block.BaseManifestSHA256 = &att.ManifestSHA256
	block.Ordinal = 2
	job, err = m.RunBackupContext(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := job.Snapshot.Coverage.Outstanding; len(got) != 1 || got[0] != want || p.puts.Load() != 1 || job.seedStopReason != "inventory_exhausted" {
		t.Fatalf("revisited file: %v %v", got, job)
	}
}

func TestSliceCrashResumeAndSample(t *testing.T) {
	dir, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = dir.Close() }()
	file := backupFile{sourcePath: createTempFile(t, t.TempDir(), "crash", "data"), snapshotPath: "path_0/crash", size: 4}
	for i := range 4 {
		c, err := openSeedCrashes(dir)
		if err != nil {
			t.Fatal(err)
		}
		d := &seedDispatch{seedAdmission: newSeedAdmission(&SeedBlock{}, nil, time.Now), work: t.Context()}
		cp := &seedCheckpoint{dispatch: d, crashes: c}
		ok, err := cp.selectFile(fileDecision{file: file, kind: slotUpload})
		if i == 2 {
			// Put off, neither lost nor given up. Its last try comes at the end.
			if err != nil || ok || len(cp.held) != 1 || cp.outstandingCount != 0 {
				t.Fatalf("not held: %v, %+v, %v", ok, cp.held, err)
			}
			cp.lastTries = true
			ok, err = cp.selectFile(cp.held[0].fileDecision)
		}
		if err != nil || ok != (i < 3) {
			t.Fatalf("attempt %d admitted %v: %v", i, ok, err)
		}
		if ok {
			if err := c.begin(journalLookupKey(file)); err != nil {
				t.Fatal(err)
			}
		}
		if i == 3 {
			for j := range coverageSampleLimit + 1 {
				f := backupFile{sourcePath: fmt.Sprintf("bad-%d-\xff", j)}
				if admitted, err := cp.selectFile(fileDecision{file: f}); err != nil || admitted {
					t.Fatal(admitted, err)
				}
			}
			got := cp.coverage.Outstanding
			if len(got) != coverageSampleLimit || got[0].Reason != "set_aside_after_crashes" || got[1].Reason != "unreadable" || !strings.Contains(got[1999].Path, "1998") {
				t.Fatal("wrong bounded sample")
			}
		}
		// Process loss between admission and settlement leaves the flight marker.
		if err := c.close(); err != nil {
			t.Fatal(err)
		}
	}
}

type timedSliceSession struct{ *checkpointSession }

func (p *timedSliceSession) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if strings.Contains(key, "/files/") {
		duration := time.Second
		if strings.Contains(key, "large") {
			duration = 25 * time.Second
		}
		select {
		case <-time.After(duration):
		case <-ctx.Done():
			return providers.UploadDigest{}, ctx.Err()
		}
	}
	return p.checkpointSession.UploadWithDigest(ctx, local, key)
}

func TestSliceDedicatedTransfer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m, p, root := checkpointManager(t)
		m.config.Provider = &timedSliceSession{p}
		block := m.config.Seed.Block
		block.SliceMaxSeconds = 20
		createTempFile(t, root, "large", strings.Repeat("a", 75))
		createTempFile(t, root, "later", strings.Repeat("b", 76))
		job, err := m.RunBackupContext(t.Context(), nil)
		if err != nil || job.seedStopReason != "slice_time" || p.puts.Load() != 1 {
			t.Fatal("failed to defer", job, err)
		}
		base := p.id
		p.id = brokeredJournalID
		att := attestationOfStored(t, p.backing, base)
		m.config.BaseSnapshotID = &base
		m.config.BaseAttestation = att
		block.BaseSnapshotID = &base
		block.BaseManifestSHA256 = &att.ManifestSHA256
		block.Ordinal = 2
		start := time.Now()
		job, err = m.RunBackupContext(t.Context(), nil)
		if err != nil || job.seedStopReason != "slice_time" || p.puts.Load() != 2 || job.FilesBackedUp != 2 || time.Since(start) != 25*time.Second {
			t.Fatal("dedicated slice", job, err)
		}
	})
}

func TestSliceMinimumSpan(t *testing.T) {
	m, p, _ := checkpointManager(t)
	m.config.Seed.Block.SliceMaxSeconds = 5
	job, err := m.RunBackupContext(t.Context(), nil)
	if err != nil || job.seedStopReason != "slice_time" || job.Snapshot != nil || p.published.Load() {
		t.Fatal(job, err)
	}
}

func TestSliceStopDuringWalk(t *testing.T) {
	m, p, _ := checkpointManager(t)
	var request func()
	ctx := WithSeedStop(t.Context(), func(fn func()) func() { request = fn; return func() {} })
	run := &streamRun{source: func(w *walkSink) error { request(); return errBackupStopped }}
	job, err := m.runWithPass(ctx, nil, run)
	if err != nil || job.seedStopReason != "stop_requested" || job.Status != jobStatusCompleted || job.Snapshot != nil || p.published.Load() {
		t.Fatal(job, err)
	}
}

type sliceAccessError struct {
	*checkpointSession
	path     string
	cause    error
	attempts int
}

func (p *sliceAccessError) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if strings.Contains(key, "/files/") && strings.HasSuffix(key, "/bad.gz") {
		p.attempts++
		return providers.UploadDigest{}, &os.PathError{Op: "open", Path: p.path, Err: p.cause}
	}
	return p.checkpointSession.UploadWithDigest(ctx, local, key)
}

func TestSliceReadFailures(t *testing.T) {
	defer SetUploadRetryDelaysForTest(0)()
	defer setUploadConcurrencyForTest(1)()
	for _, tc := range []struct {
		name         string
		seed, source bool
		attempts     int
	}{
		{"ordinary", false, true, 2}, {"source", true, true, 1}, {"destination", true, false, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, p, root := checkpointManager(t)
			file := createTempFile(t, root, "bad", "bad")
			session := &sliceAccessError{checkpointSession: p, path: file, cause: os.ErrPermission}
			if !tc.source {
				session.path = "destination"
			}
			if !tc.seed {
				m.config.Seed = nil
			}
			m.config.Provider = session
			job, err := m.RunBackupContext(t.Context(), nil)
			if err != nil || session.attempts != tc.attempts {
				t.Errorf("attempts %d want %d, err %v", session.attempts, tc.attempts, err)
			}
			if tc.seed && err == nil {
				got := job.Snapshot.Coverage.Outstanding
				if len(got) != 0 {
					t.Errorf("outstanding %v", got)
				}
			}
		})
	}
}

func TestSeedDeferredOrder(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	for _, ordinaryFirst := range []bool{false, true} {
		m, p, root := checkpointManager(t)
		// Put the target last by size for promotion, first for the yield.
		data := "larger"
		if ordinaryFirst {
			data = "x"
		}
		big := createTempFile(t, root, "big", data)
		run := &streamRun{budget: 256}
		run.seedVisit = func(r seedinventory.Record) error {
			if r.Path == "path_0/big" {
				c := run.seed
				c.crashes.deferred = big
				if ordinaryFirst {
					c.coverage.Ordinal = 2
					return c.crashes.appendRecord(outstandingRecord{Path: []byte(big), Windows: 1, LongestWindow: 4 * time.Hour, WindowOrdinal: 1})
				}
			}
			return nil
		}
		if _, err := m.runWithPass(t.Context(), nil, run); err != nil {
			t.Fatal(err)
		}
		want := "big.gz"
		if ordinaryFirst {
			want = "new.gz"
		}
		var first string
		for _, k := range p.uploadedKeys() {
			if strings.Contains(k, "/files/") {
				first = filepath.Base(k)
				break
			}
		}
		if first != want {
			t.Errorf("first %q want %q", first, want)
		}
	}
}

func TestSeedGoneAccounting(t *testing.T) {
	m, p, root := checkpointManager(t)
	session := &sliceAccessError{checkpointSession: p, path: createTempFile(t, root, "bad", "data"), cause: os.ErrNotExist}
	m.config.Provider = session
	job, err := m.RunBackupContext(t.Context(), nil)
	if err != nil || job.Snapshot == nil {
		t.Fatal(err)
	}
	s := job.Snapshot
	if session.attempts != 1 || job.ErrorCount != 0 || s.IncompleteFiles != 0 || len(s.Coverage.PendingRoots) != 0 || len(s.Coverage.Outstanding) != 0 {
		t.Fatal(session.attempts, job.ErrorCount, s.IncompleteFiles, s.Coverage)
	}
}
