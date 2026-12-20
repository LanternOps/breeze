package backup

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/vss"
)

func TestSeedReconcileView(t *testing.T) {
	testPhaseSpace(t)
	s := newSeriesServer(t, 3)
	s.slice(t, 1, "", "")
	if err := os.Remove(filepath.Join(s.root, "f002")); err != nil {
		t.Fatal(err)
	}
	last := s.slice(t, 10, "", "")
	if len(last.Coverage.Outstanding) != 0 || last.CoverageKind != "seed_checkpoint" {
		t.Fatalf("vanished candidate: %+v", last.Coverage)
	}
	s.next.SliceKind = "reconcile"
	name := filepath.Join(s.root, "f000")
	stamp := time.Now().Add(-48 * time.Hour)
	if err := os.Chtimes(name, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	job, err := s.run(t, 10, "")
	if err != nil || job.Snapshot == nil || job.Snapshot.CoverageKind != "selection_complete" || job.ReferencedFiles != 1 || job.SeedResult.LiveRoots != 1 {
		t.Fatalf("reconcile %+v %v", job, err)
	}
	if o := job.SeedResult.Outcomes; o.Carried != 1 || o.Replaced != 1 {
		t.Fatalf("changed timestamp: %+v", o)
	}
	dir, ok := resolveJournalDir(s.stage)
	if !ok {
		t.Fatal("no journal")
	}
	if _, err := os.Stat(filepath.Join(seedStateDir(dir, "cfg"), "active.json")); err != nil {
		t.Fatalf("lost state before promotion: %v", err)
	}
}

func TestSeedReconcileMissingRoot(t *testing.T) {
	s := newSeriesServer(t, 2)
	s.slice(t, 10, "", "")
	s.next.SliceKind = "reconcile"
	if err := os.Rename(s.root, s.root+"-away"); err != nil {
		t.Fatal(err)
	}
	job, err := s.run(t, 10, "")
	if err != nil || job.Snapshot == nil || job.SeedResult.Outcomes.Carried != 2 || job.SeedResult.UnknownSubtrees != 1 || job.ErrorCount != 1 || job.Snapshot.CoverageKind != "selection_complete" {
		t.Fatalf("missing root %+v %v", job, err)
	}
}

func TestSeedReconcileInterruptedWalk(t *testing.T) {
	s := newSeriesServer(t, 2)
	s.slice(t, 10, "", "")
	s.next.SliceKind = "reconcile"
	expired := time.Now().Add(-time.Second)
	s.next.WindowClosesAt = &expired
	job, err := s.run(t, 10, "")
	if err != nil || job.Snapshot == nil || job.SeedResult.Outcomes.Carried != 2 || job.Snapshot.CoverageKind != checkpointKind {
		t.Fatalf("interrupted %+v %v", job, err)
	}
}

func TestSeedFreshShadow(t *testing.T) {
	for _, fail := range []bool{false, true} {
		m, p, root := checkpointManager(t)
		m.config.Paths = append(m.config.Paths, t.TempDir())
		job, err := m.RunBackupContext(t.Context(), nil)
		if err != nil || job.SeedResult.LiveRoots != 2 {
			t.Fatalf("empty live root: %+v %v", job, err)
		}
		base := p.id
		p.id = brokeredJournalID
		att := attestationOfStored(t, p.backing, base)
		m.config.BaseSnapshotID = &base
		m.config.BaseAttestation = att
		b := m.config.Seed.Block
		b.BaseSnapshotID, b.BaseManifestSHA256 = &base, &att.ManifestSHA256
		b.Ordinal, b.SliceKind = 2, "reconcile"
		instant := time.Now().UTC()
		provider := &fakeVSSProvider{session: &vss.VSSSession{CreatedAt: instant.Add(time.Hour)}}
		provider.onCreate = func() { instant = time.Now().UTC() }
		wantLive := int64(2)
		if fail {
			provider.createErr = errors.New("VSS unavailable")
		} else {
			shadow := t.TempDir()
			provider.session.ShadowPaths = map[string]string{filepath.VolumeName(root): shadow}
			shadowedSourceDir(t, shadow, m.config.Paths[1])
			copyPath := createTempFile(t, shadowedSourceDir(t, shadow, root), "new", "abc")
			stat, err := os.Stat(filepath.Join(root, "new"))
			if err != nil {
				t.Fatal(err)
			}
			if err := os.Chtimes(copyPath, stat.ModTime(), stat.ModTime()); err != nil {
				t.Fatal(err)
			}
			// A current shadow does not erase the referenced live capture.
			// The empty second root has only the current shadow view.
			wantLive = 1
		}
		m.config.VSSProvider, m.config.VSSEnabled = provider, true
		job, err = m.RunBackupContext(t.Context(), nil)
		if err != nil || job.Snapshot == nil || job.Snapshot.CoverageKind != "selection_complete" || job.SeedResult.LiveRoots != wantLive || job.ReferencedFiles != 1 || job.Snapshot.Coverage.RootViews["path_0"] != "live" {
			t.Fatalf("view: %+v %v", job, err)
		}
		if created, _ := provider.counts(); created != 1 || !fail && job.Snapshot.Coverage.CutoffAt.After(instant) {
			t.Fatalf("created %d cutoff %v want %v", created, job.Snapshot.Coverage.CutoffAt, instant)
		}
	}
}

func TestSeedReconcileImplicitDirectory(t *testing.T) {
	testPhaseSpace(t)
	s := newSeriesServer(t, 2)
	s.slice(t, 10, "", "")
	s.next.SliceKind = "reconcile"
	name := filepath.Join(s.root, "f000")
	if err := os.Remove(name); err != nil {
		t.Fatal(err)
	}
	createTempFileIn(t, name, "child", "new")
	if err := os.Chmod(name, 0755); err != nil {
		t.Fatal(err)
	}
	job, err := s.run(t, 10, "")
	if err != nil || job.SeedResult.Outcomes.Replaced != 1 || job.SeedResult.Outcomes.Carried != 1 || job.SeedResult.Outcomes.DroppedDeleted != 0 {
		t.Fatalf("kind change %+v %v", job.SeedResult, err)
	}
}

func TestSeedReconcileEvidence(t *testing.T) {
	d := testSpool(t)
	c := newSeedCheckpoint(d, 4096, []string{"z", "a"}, nil)
	r := &seedReconcile{evidence: d.New(4096, walkLess), emission: d.New(4096, walkLess)}
	c.reconcile = r
	c.coverage.InventoryComplete = true
	defer func() {
		if err := errors.Join(c.entries.Close(), r.evidence.Close(), r.emission.Close(), r.folded.Close()); err != nil {
			t.Error(err)
		}
	}()
	for i := range coverageSampleLimit + 1 {
		if err := c.unknownPath(filepath.Join("a", fmt.Sprint(i))); err != nil {
			t.Fatal(err)
		}
	}
	b := baseSpoolOptions{dir: d, budget: 4096, checkpoint: true}.builder()
	keep := filepath.Join("a", "2000", "keep")
	for _, name := range []string{keep, keep, filepath.Join("a", "20000", "remove")} {
		b.keep(&SnapshotFile{SourcePath: name, BackupPath: name})
	}
	base, _, err := b.finish(&Snapshot{ID: "prior", Junctions: []SnapshotJunction{{SourcePath: filepath.Join("a", "gone")}, {SourcePath: filepath.Join("a", "2000", "junction")}}}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := base.Close(); err != nil {
			t.Error(err)
		}
	}()
	if err := c.add(SnapshotFile{SourcePath: filepath.Join("z", "new"), BackupPath: "new", SeedRoot: "path_0"}, false); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	snap := &Snapshot{}
	sink, err := newManifestSink(&buf, snap)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.merge(t.Context(), base, snap, newSDTable(), sink, &streamResult{}); err != nil {
		t.Fatal(err)
	}
	if err := sink.Finish(snap); err != nil {
		t.Fatal(err)
	}
	var wire Snapshot
	if err := json.Unmarshal(buf.Bytes(), &wire); err != nil {
		t.Fatal(err)
	}
	if len(wire.Files) != 3 || wire.Files[0].BackupPath != "new" || wire.Files[1].SourcePath != keep || len(wire.Junctions) != 1 || c.outcomes != (seedOutcomes{Carried: 2, DroppedDeleted: 1}) || len(wire.Coverage.UnknownSubtrees) != coverageSampleLimit {
		t.Fatalf("files %+v junctions %+v outcomes %+v", wire.Files, wire.Junctions, c.outcomes)
	}
}

func TestSeedReconcileOutstandingAdoption(t *testing.T) {
	s := newSeriesServer(t, 2)
	s.slice(t, 10, "", "")
	s.next.SliceKind = "reconcile"
	name := filepath.Join(s.root, "f001")
	settledFile(t, s.root, "f001", "changed")
	dir, ok := resolveJournalDir(s.stage)
	if !ok {
		t.Fatal("journal")
	}
	state, err := openSeedState(seedStateDir(dir, "cfg"), false)
	if err != nil {
		t.Fatal(err)
	}
	defer state.close()
	c := &seedCheckpoint{state: state.config}
	if err := c.startReconcile(testSpool(t), 1024, s.next.LayoutFingerprint); err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(c.crashes.record(name, "set_aside_after_crashes"), c.closeCrashes(), c.reconcile.evidence.Close(), c.reconcile.emission.Close()); err != nil {
		t.Fatal(err)
	}
	if _, err := s.run(t, 10, "manifest"); err == nil {
		t.Fatal("missing lost ack")
	}
	job, err := s.run(t, 10, "adopt")
	if err != nil {
		t.Fatal(err)
	}
	snap := s.promote(t, job)
	if snap == nil || job.Status != jobStatusPartial || job.ErrorCount != 1 || job.SeedResult.OutstandingFiles != 1 || job.SeedResult.Outcomes.Carried != 1 || snap.IncompleteFiles != 1 || len(snap.IncompleteFilePaths) != 1 || snap.IncompleteFilePaths[0] != name {
		t.Fatalf("adopted %+v snapshot %+v", job, snap)
	}
}

func TestSeedReconcileEmptyBound(t *testing.T) {
	s := newSeriesServer(t, 1)
	s.slice(t, 10, "", "")
	s.next.SliceKind = "reconcile"
	if err := os.Remove(filepath.Join(s.root, "f000")); err != nil {
		t.Fatal(err)
	}
	settledFile(t, s.root, "added", "data")
	job, err := s.run(t, 0, "")
	if err != nil || job.Snapshot != nil || job.SeedResult.StopReason != "objects" {
		t.Fatalf("empty bounded slice %+v %v", job.SeedResult, err)
	}
	s.next.BaseEpoch++
	if snap := s.slice(t, 10, "", ""); snap.CoverageKind != "selection_complete" || len(snap.Files) != 1 {
		t.Fatalf("failed to converge %+v", snap)
	}
}

func TestSeedVanishedAfterOutstanding(t *testing.T) {
	defer SetUploadRetryDelaysForTest(0)()
	s := newSeriesServer(t, 2)
	for range 3 {
		s.slice(t, 10, "deadline", "")
	}
	if err := os.Remove(filepath.Join(s.root, "f001")); err != nil {
		t.Fatal(err)
	}
	if got := s.slice(t, 10, "", "").Coverage.Outstanding; len(got) != 0 {
		t.Fatalf("stale outstanding %+v", got)
	}
	s.next.SliceKind = "reconcile"
	if last := s.slice(t, 10, "", ""); last.CoverageKind != "selection_complete" || len(last.Coverage.Outstanding) != 0 {
		t.Fatalf("close %+v", last.Coverage)
	}
}

func TestSeedReconcileCounts(t *testing.T) {
	testPhaseSpace(t)
	s := newSeriesServer(t, 2)
	if err := os.Mkdir(filepath.Join(s.root, "empty"), 0700); err != nil {
		t.Fatal(err)
	}
	s.slice(t, 10, "", "")
	s.next.SliceKind = "reconcile"
	job, err := s.run(t, 10, "")
	if err != nil {
		t.Fatal(err)
	}
	r := job.SeedResult
	if r.FilesInventoried != 2 || r.FilesCovered != 3 || r.Outcomes.Carried != 3 || r.Outcomes.Replaced != 0 {
		t.Fatalf("unchanged files and directory: %+v", r)
	}
}

func TestSeedReconcileEntryThreshold(t *testing.T) {
	testPhaseSpace(t)
	s := newSeriesServer(t, 80)
	for i := range 20 {
		if err := os.Mkdir(filepath.Join(s.root, fmt.Sprintf("dir%d", i)), 0700); err != nil {
			t.Fatal(err)
		}
	}
	s.slice(t, 200, "", "")
	s.next.SliceKind = "reconcile"
	dir, _ := resolveJournalDir(s.stage)
	state, err := openSeedState(seedStateDir(dir, "cfg"), false)
	if err != nil {
		t.Fatal(err)
	}
	defer state.close()
	c := &seedCheckpoint{state: state.config}
	if err := c.startReconcile(testSpool(t), 1024, s.next.LayoutFingerprint); err != nil {
		t.Fatal(err)
	}
	for i := range 9 {
		name := fmt.Sprintf("f%03d", i)
		settledFile(t, s.root, name, "changed file")
		if err := c.crashes.record(filepath.Join(s.root, name), "set_aside_after_crashes"); err != nil {
			t.Fatal(err)
		}
	}
	if err := errors.Join(c.closeCrashes(), c.reconcile.evidence.Close(), c.reconcile.emission.Close()); err != nil {
		t.Fatal(err)
	}
	if _, err := s.run(t, 200, "manifest"); err == nil {
		t.Fatal("missing lost ack")
	}
	job, err := s.run(t, 200, "adopt")
	if err != nil {
		t.Fatal(err)
	}
	if job.Status != jobStatusCompleted || job.ErrorCount != 9 || job.SeedResult.FilesInventoried != 80 || job.SeedResult.FilesCovered != 100 ||
		job.SeedResult.FilesCoveredOnly == nil || *job.SeedResult.FilesCoveredOnly != 80 {
		t.Fatalf("status %s errors %d result %+v", job.Status, job.ErrorCount, job.SeedResult)
	}
}

func TestSeedReconcileAbortedInventory(t *testing.T) {
	testPhaseSpace(t)
	s := newSeriesServer(t, 2)
	s.slice(t, 10, "", "")
	s.next.SliceKind = "reconcile"
	// Stop between draining the walk and committing the inventory totals.
	s.limits.capBytes = 1
	job, err := s.run(t, 10, "")
	if !errors.Is(err, errManifestOverCap) || job.SeedResult.FilesInventoried != 0 || job.SeedResult.BytesInventoried != 0 {
		t.Fatalf("inventory on aborted scan %+v, error %v", job.SeedResult, err)
	}
}
