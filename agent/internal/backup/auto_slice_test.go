package backup

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func autoTrial(t *testing.T, s *seriesServer) {
	t.Helper()
	j, err := s.run(t, 100, "ordinary")
	if err != nil || j.Snapshot == nil {
		t.Fatal(err)
	}
	s.base = j.Snapshot.ID
	s.baseCount = int64(j.FilesBackedUp)
	s.att = attestationOfStored(t, s.store, s.base)
	s.next.AutoSlice = true
	s.next.SeriesID = nil
	s.next.SliceKind = "reconcile"
	s.next.BaseSnapshotID = &s.base
	s.next.BaseManifestSHA256 = &s.att.ManifestSHA256
	s.next.SliceMaxSeconds = 28800
	clear(s.writes)
}

func TestAutoAdmissionMeasuredBoundary(t *testing.T) {
	now := time.Unix(1, 0)
	a := newSeedAdmission(&SeedBlock{AutoSlice: true, SliceMaxSeconds: 60}, nil, func() time.Time { return now })
	if got := a.admit(1); got != "" {
		t.Fatal(got)
	}
	a.launch(1)
	now = now.Add(59 * time.Second)
	a.complete(1, 1, now)
	if got := a.admit(1000); got != "" {
		t.Fatalf("slow first file cut off last file: %s", got)
	}
	now = now.Add(time.Second)
	if got := a.admit(0); got != "hard_stop" {
		t.Fatalf("past boundary: %s", got)
	}
}

func TestAutoSliceBudget(t *testing.T) {
	defer setUploadRetryDelayForTest(0)()
	for _, tc := range []struct {
		name       string
		limit      int32
		mode, stop string
		failures   int
	}{
		{"exactly fits", 2, "", "", 0}, {"last zero byte deferred", 1, "", "objects", 0}, {"upload failure", 3, "deadline", "", 1}, {"failure and deferral", 1, "deadline", "objects", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newSeriesServer(t, 1)
			autoTrial(t, s)
			if tc.failures != 0 {
				settledFile(t, s.root, "f001", "bad")
			}
			settledFile(t, s.root, "middle", "x")
			settledFile(t, s.root, "zero", "")
			j, err := s.run(t, tc.limit, tc.mode)
			if err != nil || j.Snapshot == nil {
				t.Fatalf("job %v: %v", j, err)
			}
			r := j.SeedResult
			if j.ErrorCount != tc.failures || r.Fit != (tc.stop == "") || r.StopReason != tc.stop {
				t.Fatalf("failures %d, result %+v", j.ErrorCount, r)
			}
			if r.Fit {
				if j.Snapshot.CoverageKind != "" || j.Snapshot.Coverage != nil || j.Snapshot.IncompleteFiles != tc.failures || s.probes != 0 {
					t.Fatalf("ordinary result %+v probes %d", j.Snapshot, s.probes)
				}
			} else if j.Snapshot.CoverageKind != checkpointKind || s.promote(t, j) == nil || r.BytesRemaining != int64(3*tc.failures) {
				t.Fatalf("checkpoint %+v", r)
			}
		})
	}
}

func TestAutoSliceCheckpointEvidence(t *testing.T) {
	s := newSeriesServer(t, 4)
	hidden := createTempFileIn(t, filepath.Join(s.root, "hidden"), "keep", "original")
	autoTrial(t, s)
	if err := os.Remove(filepath.Join(s.root, "f001")); err != nil {
		t.Fatal(err)
	}
	settledFile(t, s.root, "f000", "updated")
	settledFile(t, s.root, "f002", "later")
	if err := os.Chmod(filepath.Dir(hidden), 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chmod(filepath.Dir(hidden), 0755); err != nil {
			t.Error(err)
		}
	})
	denyListing(t, filepath.Dir(hidden))
	j, err := s.run(t, 1, "")
	if err != nil {
		t.Fatal(err)
	}
	cp := s.promote(t, j)
	if cp == nil || cp.CoverageKind != checkpointKind || j.SeedResult.Outcomes.DroppedDeleted != 1 || j.SeedResult.BytesRemaining != 5 {
		t.Fatalf("checkpoint %+v", j.SeedResult)
	}
	if os.Geteuid() != 0 && j.SeedResult.UnknownSubtrees != 1 {
		t.Fatalf("unknown %+v", cp.Coverage)
	}
	want := map[string]string{"f000": "updated", "f002": "xxx", "f003": "xxxx", "keep": "original"}
	for _, f := range cp.Files {
		if f.Kind == KindDir {
			continue
		}
		name := filepath.Base(f.SourcePath)
		if got := string(s.store.files[f.BackupPath]); got != want[name] {
			t.Fatalf("%s = %q", name, got)
		}
		delete(want, name)
	}
	if len(want) != 0 {
		t.Fatal(want)
	}
}

func TestAutoSliceAdoption(t *testing.T) {
	for _, limit := range []int32{1, 2} {
		s := newSeriesServer(t, 1)
		autoTrial(t, s)
		settledFile(t, s.root, "b", "new")
		settledFile(t, s.root, "c", "more")
		if _, err := s.run(t, limit, "manifest"); err == nil || s.restart == nil {
			t.Fatal("missed lost acknowledgement")
		}
		j, err := s.run(t, limit, "adopt")
		if err != nil || j.Snapshot == nil || j.SeedResult.Fit != (limit == 2) || limit == 1 && s.promote(t, j) == nil {
			t.Fatalf("adoption %+v: %v", j, err)
		}
	}
}

type autoClockWriter struct {
	*checkpointSession
	tick func()
}

func (p *autoClockWriter) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	d, err := p.checkpointSession.UploadWithDigest(ctx, local, key)
	if filepath.Base(key) == "new.gz" {
		p.tick()
	}
	return d, err
}

func TestAutoSliceDrainBoundary(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	for _, extra := range []bool{false, true} {
		m, p, root := checkpointManager(t)
		id := brokeredJournalID
		att := seedAttestedBase(t, p.backing, m, id, settledFile(t, root, "a", "unchanged"))
		m.config.BaseSnapshotID, m.config.BaseAttestation = &id, att
		b := m.config.Seed.Block
		b.AutoSlice, b.SeriesID, b.SliceKind, b.BaseSnapshotID, b.BaseManifestSHA256, b.SliceMaxSeconds = true, nil, "reconcile", &id, &att.ManifestSHA256, 60
		if extra {
			settledFile(t, root, "z", "")
		}
		start := time.Now()
		end := start.Add(time.Minute)
		b.WindowClosesAt = &end
		clock := make(chan struct{})
		m.config.Provider = &autoClockWriter{p, func() { close(clock) }}
		j, err := m.runWithPass(t.Context(), nil, &streamRun{seedNow: func() time.Time {
			select {
			case <-clock:
				return end
			default:
				return start
			}
		}})
		if err != nil || j.Snapshot == nil || j.SeedResult.Fit == extra || j.FilesBackedUp != 2 || extra != (j.Snapshot.CoverageKind == checkpointKind) {
			t.Fatalf("extra %t, job %+v: %v", extra, j, err)
		}
	}
}

func TestAutoSliceLastWorkerLimit(t *testing.T) {
	defer setUploadConcurrencyForTest(2)()
	for _, limit := range []error{providers.ErrSeedCallsLimit, providers.ErrSeedObjectsLimit} {
		m, p, root := checkpointManager(t)
		id := brokeredJournalID
		att := seedAttestedBase(t, p.backing, m, id, settledFile(t, root, "a", "unchanged"))
		m.config.BaseSnapshotID, m.config.BaseAttestation = &id, att
		b := m.config.Seed.Block
		b.AutoSlice, b.SeriesID, b.SliceKind, b.BaseSnapshotID, b.BaseManifestSHA256 = true, nil, "reconcile", &id, &att.ManifestSHA256
		settledFile(t, root, "z", "xyz")
		p.limit = limit
		j, err := m.RunBackupContext(t.Context(), nil)
		if err != nil || j.Snapshot == nil || j.Snapshot.CoverageKind != checkpointKind || j.SeedResult.Fit || j.SeedResult.BytesRemaining != 3 || p.early.Load() || j.ErrorCount != 0 || j.FilesBackedUp != 2 {
			t.Fatalf("limit %v: %+v %v", limit, j, err)
		}
	}
}

func TestAutoSlicePreflight(t *testing.T) {
	for _, mode := range []string{"closed", "unsupported", "checkpoint base"} {
		t.Run(mode, func(t *testing.T) {
			m, p, root := checkpointManager(t)
			id := brokeredJournalID
			att := seedAttestedBase(t, p.backing, m, id, filepath.Join(root, "new"))
			if mode == "checkpoint base" {
				storeManifest(t, p.backing, &Snapshot{ID: id, BackupIdentity: m.runBackupIdentity(), CoverageKind: checkpointKind, Coverage: &SeedCoverage{}, Files: []SnapshotFile{}})
				att = attestationOfStored(t, p.backing, id)
			}
			m.config.BaseSnapshotID, m.config.BaseAttestation = &id, att
			b := m.config.Seed.Block
			b.AutoSlice, b.SeriesID, b.SliceKind, b.BaseSnapshotID, b.BaseManifestSHA256 = true, nil, "reconcile", &id, &att.ManifestSHA256
			if mode == "closed" {
				end := time.Now().Add(-time.Minute)
				b.WindowClosesAt = &end
			}
			p.headOnly = mode == "unsupported"
			j, err := m.RunBackupContext(t.Context(), nil)
			switch mode {
			case "closed":
				if err != nil || j.Snapshot != nil || j.SeedResult.Fit || j.SeedResult.StopReason == "" || p.published.Load() {
					t.Fatalf("closed window %+v %v", j, err)
				}
			case "unsupported":
				if err != nil || j.Snapshot == nil || j.Snapshot.CoverageKind != "" || j.SeedDecline == nil || j.SeedResult.Fit {
					t.Fatalf("decline %+v %v", j, err)
				}
			case "checkpoint base":
				if err == nil || j.Snapshot != nil || p.puts.Load() != 0 {
					t.Fatalf("accepted checkpoint %+v %v", j, err)
				}
			}
		})
	}
}

func TestAutoSliceFirstUploadStopped(t *testing.T) {
	s := newSeriesServer(t, 1)
	autoTrial(t, s)
	settledFile(t, s.root, "f000", "new content")
	j, err := s.run(t, 0, "")
	if err != nil || j.Snapshot == nil || j.Snapshot.CoverageKind != checkpointKind || j.SeedResult.Fit || j.SeedResult.BytesRemaining != 11 || j.SeedResult.Outcomes.Carried != 1 {
		t.Fatalf("deferred replacement: %+v, %v", j, err)
	}
}

func TestAutoSliceAdoptWrongParent(t *testing.T) {
	s := newSeriesServer(t, 1)
	autoTrial(t, s)
	j, err := s.run(t, 2, "manifest")
	if err == nil || s.restart == nil || j.Snapshot == nil {
		t.Fatal("expected lost acknowledgement", err)
	}
	snapshot := *j.Snapshot
	snapshot.BaseSnapshotID = "different"
	storeManifest(t, s.store, &snapshot)
	j, err = s.run(t, 2, "adopt")
	if err == nil || j.SeedResult.Fit || j.Snapshot != nil {
		t.Fatalf("adopted another parent %+v", j)
	}
}

func TestAutoSliceFailureSettledAfterStop(t *testing.T) {
	d, release := startSeedDispatch(t.Context(), &SeedBlock{AutoSlice: true}, newMockProvider())
	defer release()
	c := newSeedCheckpoint(testSpool(t), 1024, nil, nil)
	defer closeDecisionTest(t, c.entries)
	c.dispatch = d
	c.reconcile = &seedReconcile{}
	f := backupFile{sourcePath: "item", snapshotPath: "path_0/item", size: 3}
	out := fileUploadOutcome{err: os.ErrPermission}
	// The worker returned its error before a pause. A delayed commit must
	// keep that outcome even though the worker context has since closed.
	d.cancel()
	if err := c.settle(f, out); err != nil || c.budgetDeferred != 0 || out.skipSeedFailure(c, f) {
		t.Fatalf("ordinary failure deferred=%d, err=%v", c.budgetDeferred, err)
	}
}

func TestAutoSliceUnvisitedPermissions(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	m, p, root := checkpointManager(t)
	id := brokeredJournalID
	file := settledFile(t, root, "z", "unchanged")
	info, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	key := path.Join(snapshotRootDir, id, "files", "path_0", "z.gz")
	data := []byte("unchanged")
	p.backing.files[key] = data
	old := base64.StdEncoding.EncodeToString([]byte("old permissions"))
	storeManifest(t, p.backing, &Snapshot{ID: id, BackupIdentity: m.runBackupIdentity(), SecurityDescriptors: []string{old}, Files: []SnapshotFile{{SourcePath: file, BackupPath: key, Size: info.Size(), ModTime: info.ModTime(), Checksum: digestBytes(data).SHA256, SDIndex: 1}}})
	att := attestationOfStored(t, p.backing, id)
	m.config.BaseSnapshotID, m.config.BaseAttestation = &id, att
	b := m.config.Seed.Block
	b.AutoSlice, b.SeriesID, b.SliceKind, b.BaseSnapshotID, b.BaseManifestSHA256 = true, nil, "reconcile", &id, &att.ManifestSHA256
	m.config.CaptureSecurityDescriptors = true
	m.readSecurity = func(string) ([]byte, error) { return []byte("new permissions"), nil }
	settledFile(t, root, "other", "changed")
	p.limit = providers.ErrSeedObjectsLimit
	j, err := m.RunBackupContext(t.Context(), nil)
	if err != nil || j.Snapshot == nil || j.Snapshot.CoverageKind != checkpointKind {
		t.Fatal(err)
	}
	var wire Snapshot
	if err := json.Unmarshal(p.backing.files[path.Join(snapshotRootDir, j.Snapshot.ID, snapshotManifestKey)], &wire); err != nil {
		t.Fatal(err)
	}
	row := entryFor(t, &wire, file)
	if row.SDIndex < 1 || wire.SecurityDescriptors[row.SDIndex-1] != old {
		t.Fatal("unvisited entry changed permissions")
	}
}
