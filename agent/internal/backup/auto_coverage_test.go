package backup

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// The fixture starts with one unchanged base entry and one new file.
func autoCoverageManager(t *testing.T) (*BackupManager, *checkpointSession, string) {
	t.Helper()
	m, p, root := checkpointManager(t)
	id := brokeredJournalID
	att := seedAttestedBase(t, p.backing, m, id, settledFile(t, root, "a", "same"))
	m.config.BaseSnapshotID, m.config.BaseAttestation = &id, att
	b := m.config.Seed.Block
	b.AutoSlice, b.SeriesID, b.SliceKind = true, nil, "reconcile"
	b.BaseSnapshotID, b.BaseManifestSHA256, b.SliceMaxSeconds = &id, &att.ManifestSHA256, 60
	return m, p, root
}

type autoTimeBudget struct {
	*checkpointSession
	uploaded atomic.Bool
}

func (p *autoTimeBudget) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	d, err := p.checkpointSession.UploadWithDigest(ctx, local, key)
	if err == nil && strings.Contains(key, "/files/") {
		p.uploaded.Store(true)
	}
	return d, err
}

func TestAutoSliceFlushAtTimeLimit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		defer setUploadConcurrencyForTest(2)()
		m, p, root := autoCoverageManager(t)
		settledFile(t, root, "next", "xyz")
		settledFile(t, root, "z", "xyz")
		clock := &autoTimeBudget{checkpointSession: p}
		m.config.Provider = clock
		// The first successful worker crosses the time limit. The second
		// may already have started, but the third must wait for a result.
		start := time.Now()
		j, err := m.runWithPass(t.Context(), nil, &streamRun{seedNow: func() time.Time {
			if clock.uploaded.Load() {
				return start.Add(time.Minute)
			}
			return start
		}})
		puts := int(p.puts.Load())
		if err != nil || j.Snapshot == nil || j.Snapshot.CoverageKind != checkpointKind ||
			puts < 1 || puts > 2 || j.SeedResult.BytesRemaining != int64(3*(3-puts)) || j.SeedResult.StopReason != "hard_stop" {
			t.Fatalf("time stop after %d uploads: %+v, %v", puts, j, err)
		}
		var wire Snapshot
		if err := json.Unmarshal(p.backing.files[path.Join(snapshotRootDir, j.Snapshot.ID, snapshotManifestKey)], &wire); err != nil {
			t.Fatal(err)
		}
		for _, key := range p.uploadedKeys() {
			if strings.Contains(key, "/files/") {
				entry := entryFor(t, &wire, filepath.Join(root, strings.TrimSuffix(path.Base(key), ".gz")))
				if entry.BackupPath != key {
					t.Fatalf("uploaded %q, committed %+v", key, entry)
				}
			}
		}
		if len(wire.Files) != 1+puts {
			t.Fatalf("expected the base and %d uploads, got %+v", puts, wire.Files)
		}
	})
}

func TestAutoSliceBudgetErrorDuringRetry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		defer SetUploadRetryDelaysForTest(0)()
		m, retry, _ := autoLastManager(t)
		// The worker returns the limit as its file error when the deadline
		// cancels its context during the retry.
		retry.retryErr = fmt.Errorf("retry: %w", providers.ErrSeedCallsLimit)
		j, err := m.RunBackupContext(t.Context(), nil)
		if err != nil || j.Snapshot == nil || j.Snapshot.CoverageKind != checkpointKind ||
			retry.attempts != 2 || j.SeedResult.StopReason != "calls" || j.SeedResult.BytesRemaining != 4 || j.ErrorCount != 0 {
			t.Fatalf("attempts=%d, job=%+v, err=%v", retry.attempts, j, err)
		}
	})
}

func TestAutoSliceRejectFinishedSeriesAdoption(t *testing.T) {
	s := newSeriesServer(t, 1)
	autoTrial(t, s)
	settledFile(t, s.root, "more", "content")
	if _, err := s.run(t, 0, "manifest"); err == nil || s.restart == nil {
		t.Fatal("expected lost checkpoint acknowledgement", err)
	}
	var wire Snapshot
	for key := range s.writes {
		if path.Base(key) == snapshotManifestKey {
			if err := json.Unmarshal(s.store.files[key], &wire); err != nil {
				t.Fatal(err)
			}
		}
	}
	if wire.CoverageKind != checkpointKind {
		t.Fatalf("expected an uploaded checkpoint, got %q", wire.CoverageKind)
	}
	// Keep the saved counts, parent, ordinal and capture time valid.
	wire.CoverageKind = selectionComplete
	storeManifest(t, s.store, &wire)
	j, err := s.run(t, 1, "adopt")
	if err == nil || j.Snapshot != nil || j.SeedResult.Fit {
		t.Fatalf("adopted a finished series for a fresh comparison: %+v", j)
	}
}

func TestAutoSliceEmptyRootWarning(t *testing.T) {
	s := newSeriesServer(t, 1)
	root := t.TempDir()
	s.extraRoots = []string{root}
	child := settledFile(t, root, "old", "gone")
	autoTrial(t, s)
	if err := os.Remove(child); err != nil {
		t.Fatal(err)
	}
	ordinary, err := s.run(t, 10, "ordinary")
	if err != nil || ordinary.Snapshot == nil || ordinary.ErrorCount != 0 {
		t.Fatalf("ordinary empty root: %+v, %v", ordinary, err)
	}
	j, err := s.run(t, 10, "")
	if err != nil || j.Snapshot == nil || !j.SeedResult.Fit || j.Warning != ordinary.Warning || j.ErrorCount != ordinary.ErrorCount {
		t.Fatalf("empty root changed result: %+v, %v", j, err)
	}
}

func TestAutoSliceDuplicateBaseOrder(t *testing.T) {
	s := newSeriesServer(t, 1)
	autoTrial(t, s)
	var base Snapshot
	if err := json.Unmarshal(s.store.files[s.att.ManifestKey], &base); err != nil {
		t.Fatal(err)
	}
	// Lexical object order and manifest order deliberately disagree.
	first := base.Files[0]
	first.BackupPath = path.Join(path.Dir(first.BackupPath), "z.gz")
	s.store.files[first.BackupPath] = []byte("x")
	base.Files = append([]SnapshotFile{first}, base.Files...)
	base.Size += first.Size
	storeManifest(t, s.store, &base)
	s.att = attestationOfStored(t, s.store, s.base)
	s.next.BaseManifestSHA256 = &s.att.ManifestSHA256
	for _, mode := range []string{"ordinary", ""} {
		j, err := s.run(t, 10, mode)
		if err != nil || j.Snapshot == nil || j.ReferencedFiles != 1 || mode == "" && !j.SeedResult.Fit {
			t.Fatalf("mode=%q: %+v, %v", mode, j, err)
		}
		var wire Snapshot
		if err := json.Unmarshal(s.store.files[path.Join(snapshotRootDir, j.Snapshot.ID, snapshotManifestKey)], &wire); err != nil {
			t.Fatal(err)
		}
		if len(wire.Files) != 1 || wire.Files[0].BackupPath != base.Files[1].BackupPath {
			t.Fatalf("mode=%q: expected the last manifest entry, got %+v", mode, wire.Files)
		}
	}
}

func TestAutoSliceWaitForDedicatedUpload(t *testing.T) {
	defer setUploadConcurrencyForTest(2)()
	m, p, root := autoCoverageManager(t)
	// A prior slice deferred this file for a dedicated transfer. Keep
	// both files within the staging budget so that only the dedicated
	// admission rule can make the second upload wait for the first.
	settledFile(t, root, "z", "next")
	autoParityDeferred(t, m, filepath.Join(root, "new"))
	j, err := m.RunBackupContext(t.Context(), nil)
	if err != nil || j.Snapshot == nil || !j.SeedResult.Fit || p.puts.Load() != 2 || j.FilesBackedUp != 3 {
		t.Fatalf("dedicated transfer and follower: %+v, %v", j, err)
	}
}

type autoFileErrors struct{ *checkpointSession }

func (p autoFileErrors) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if strings.Contains(key, "/files/") {
		return providers.UploadDigest{}, os.ErrPermission
	}
	return p.checkpointSession.UploadWithDigest(ctx, local, key)
}

func TestAutoSliceAllUploadErrors(t *testing.T) {
	defer SetUploadRetryDelaysForTest(0)()
	m, p, root := autoCoverageManager(t)
	m.config.Provider = autoFileErrors{p}
	if err := os.Remove(filepath.Join(root, "a")); err != nil {
		t.Fatal(err)
	}
	names := []string{"new"}
	for i := range maxUploadFailureDetails + 1 {
		name := fmt.Sprintf("file-%d", i)
		settledFile(t, root, name, "data")
		names = append(names, name)
	}
	j, err := m.RunBackupContext(t.Context(), nil)
	if err == nil || j.Snapshot != nil || manifestPublished(p.fakeIssuer, brokeredIssuedID) {
		t.Fatalf("all uploads failed: %+v, %v", j, err)
	}
	for _, name := range names {
		if !strings.Contains(err.Error(), filepath.Join(root, name)) {
			t.Errorf("missing error for %q in %v", name, err)
		}
	}
}
