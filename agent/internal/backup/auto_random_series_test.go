package backup

import (
	"errors"
	"fmt"
	"maps"
	"math/rand"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// A series can reference any of its checkpoints. Compare the restored
// selection, including duplicates, independently of storage keys and order.
func seriesRows(s *Snapshot) []string {
	rows := make([]string, 0, len(s.Files))
	for _, f := range s.Files {
		rows = append(rows, comparisonKey(f, "", false))
	}
	slices.Sort(rows)
	return rows
}

func fuzzSeriesIteration(t *testing.T, seed int64) {
	r := rand.New(rand.NewSource(seed))
	defer SetUploadRetryDelaysForTest(0)()
	root := t.TempDir()
	fuzzTree(t, r, root, 4+r.Intn(24))
	roots := []string{root}
	if r.Intn(4) == 0 {
		roots = append(roots, filepath.Join(root, "a"))
	}
	ensureRoots := func() {
		for _, dir := range roots {
			if entries, err := os.ReadDir(dir); err != nil || len(entries) == 0 {
				createTempFileIn(t, dir, "anchor-file", "anchor")
			}
		}
	}
	ensureRoots()
	w := newTrialWorld(t, roots...)
	originalBase, originalAtt := w.base, w.att
	mutate := func() {
		fuzzMutate(t, r, root)
		ensureRoots()
	}
	mutate()
	fuzzTree(t, r, root, 3)
	opts := fuzzOpts{workers: []int{1, 2, 8}[r.Intn(3)], budget: []int{64, 1024, 1 << 20}[r.Intn(3)], planner: r.Intn(2) == 0, quota: -1, observe: true}
	trial := opts
	trial.auto, trial.job = true, "11111111-2222-3333-4444-000000000001"
	if r.Intn(2) == 0 {
		crash := trial
		crash.auto, crash.crashAt = r.Intn(4) != 0, 1+r.Intn(6)
		if _, _, p, err := w.run(crash); err != nil {
			if !p.dead {
				t.Fatalf("unexpected interruption: %v", err)
			}
			if r.Intn(2) == 0 {
				trial.takeover, trial.job = true, "11111111-2222-3333-4444-000000000002"
				// Lose or damage an interrupted upload before the next writer checks it.
				for _, key := range slices.Sorted(maps.Keys(p.puts)) {
					if strings.Contains(key, "/files/") {
						if r.Intn(2) == 0 {
							delete(w.store.files, key)
						} else {
							w.store.files[key] = []byte("changed")
						}
						break
					}
				}
			}
		}
	}
	if r.Intn(3) != 0 {
		trial.quota = r.Intn(6)
	}
	fault := &trialFault{permission: r.Intn(3) == 0}
	switch r.Intn(7) {
	case 0:
		fault.probe = 1 + r.Intn(35)
	case 1:
		fault.state = 1 + r.Intn(8)
	case 2:
		fault.journal = 1 + r.Intn(5)
	case 3:
		att := *w.att
		att.ManifestSHA256 = strings.Repeat("0", 64)
		w.att = &att
		originalAtt = w.att
	case 4:
		trial.stopAt = 1 + r.Intn(8)
	}
	trial.fault = fault
	j, s, p, err := w.run(trial)
	if err != nil {
		if trial.stopAt > 0 && errors.Is(err, errBackupStopped) && j.Status == jobStatusStopped && !p.published && s == nil {
			return
		}
		t.Fatalf("trial %+v fault %+v: %v", trial, fault, err)
	}
	if s == nil {
		if j.SeedResult.StopReason != "" && strings.Contains(j.Warning, "No backup was made") {
			return
		}
		t.Fatal("missing snapshot")
	}
	if p.shadows.createCalls == 2 && j.SeedDecline == nil {
		t.Fatal("second pass without decline")
	}
	if s.CoverageKind == "" && j.SeedResult.Fit == (j.SeedDecline != nil) {
		t.Fatal("expected either fit or decline")
	}
	for key, n := range p.puts {
		if n > 1 && (isManifestPath(key) || p.shadows.createCalls == 1) {
			t.Errorf("%s stored %d times", key, n)
		}
	}
	series := "10101010-1234-4567-8abc-123456789abc"
	for ordinal := 2; ordinal <= 14; ordinal++ {
		for _, f := range s.Files {
			key := journalEntryKey(f)
			if _, err := os.Lstat(key); err != nil {
				t.Fatalf("retained deleted entry %s", key)
			}
			if f.HasContent() {
				data, ok := w.store.files[f.BackupPath]
				if !ok || int64(len(data)) != f.Size || digestBytes(data).SHA256 != f.Checksum {
					t.Fatalf("missing or different content for %s", key)
				}
			}
		}
		if s.CoverageKind == "" || s.CoverageKind == selectionComplete {
			if (ordinal > 2) != (s.CoverageKind == selectionComplete) {
				t.Fatalf("unexpected closing kind %q", s.CoverageKind)
			}
			ref := &fuzzWorld{t: t, roots: roots, stage: privateStreamStage(t, t.TempDir()), store: newMockProvider(), base: originalBase, att: originalAtt, n: 5000}
			ref.store.files = maps.Clone(w.store.files)
			opts.job = "oracle"
			oj, want, _, err := ref.run(opts)
			if err != nil || want == nil {
				t.Fatalf("ordinary: %v", err)
			}
			if !slices.Equal(seriesRows(s), seriesRows(want)) || j.ErrorCount != oj.ErrorCount || j.Status != oj.Status {
				t.Fatalf("slice %d differs from ordinary: %s/%d %v want %s/%d %v", ordinal-1, j.Status, j.ErrorCount, seriesRows(s), oj.Status, oj.ErrorCount, seriesRows(want))
			}
			return
		}
		if s.CoverageKind != checkpointKind || j.SeedDecline != nil {
			t.Fatalf("unexpected checkpoint %q", s.CoverageKind)
		}
		w.base, w.att = s.ID, attestationOfStored(t, w.store, s.ID)
		next := opts
		next.job = fmt.Sprintf("22222222-2222-3333-4444-%012d", ordinal)
		if ordinal < 6 {
			if r.Intn(3) == 0 {
				mutate()
			}
			next.quota = 1 + r.Intn(8)
		}
		id, sha := w.base, w.att.ManifestSHA256
		next.block = &SeedBlock{ProtocolVersion: 1, SeriesID: &series, Ordinal: ordinal, BaseEpoch: ordinal - 1, SliceKind: "reconcile", LayoutFingerprint: "layout", FilterFingerprint: "filter", SliceMaxSeconds: 28800, StopPublishSeconds: 900, LowWaterFraction: 0.1, ReserveSeconds: 7200, BaseSnapshotID: &id, BaseManifestSHA256: &sha}
		j, s, _, err = w.run(next)
		if err != nil || s == nil {
			t.Fatalf("slice %d: %v %+v", ordinal, err, j)
		}
	}
	t.Fatal("series did not close")
}
