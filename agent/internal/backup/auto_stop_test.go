package backup

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// Hold the last PUT until the file pass ends. An error returned by a retry
// can arrive after the deadline watcher has cancelled the worker.
type autoLastWriter struct {
	*checkpointSession
	stop     func()
	retryErr error
	attempts int
}

func (w *autoLastWriter) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if path.Base(key) != "z-last.gz" {
		return w.checkpointSession.UploadWithDigest(ctx, local, key)
	}
	w.attempts++
	if w.retryErr != nil && w.attempts == 1 {
		return providers.UploadDigest{}, errors.New("retry this file")
	}
	if w.stop != nil {
		w.stop()
	}
	<-ctx.Done()
	if w.retryErr != nil {
		return providers.UploadDigest{}, w.retryErr
	}
	return providers.UploadDigest{}, ctx.Err()
}

func autoLastManager(t *testing.T) (*BackupManager, *autoLastWriter, string) {
	t.Helper()
	m, p, root := checkpointManager(t)
	id := brokeredJournalID
	att := seedAttestedBase(t, p.backing, m, id, settledFile(t, root, "a", "unchanged"))
	m.config.BaseSnapshotID, m.config.BaseAttestation = &id, att
	b := m.config.Seed.Block
	b.AutoSlice, b.SeriesID, b.SliceKind, b.BaseSnapshotID, b.BaseManifestSHA256 = true, nil, "reconcile", &id, &att.ManifestSHA256
	b.SliceMaxSeconds = 20
	w := &autoLastWriter{checkpointSession: p}
	m.config.Provider = w
	settledFile(t, root, "z-last", "last")
	return m, w, root
}

func TestAutoSliceLastUploadInterrupted(t *testing.T) {
	defer SetUploadRetryDelaysForTest(0)()
	for _, workers := range []int{1, 8} {
		for _, tc := range []struct {
			name     string
			retryErr error
			failure  bool
		}{
			{"window", nil, false},
			{"time budget", nil, false},
			{"retry cancelled", context.Canceled, false},
			{"retry failed", errors.New("could not upload file"), true},
			{"session ended", fmt.Errorf("renew: %w", providers.ErrStorageSessionUnavailable), true},
			{"write refused", fmt.Errorf("put: %w", providers.ErrDestinationRefused), true},
		} {
			t.Run(fmt.Sprintf("%s/%d", tc.name, workers), func(t *testing.T) {
				defer setUploadConcurrencyForTest(workers)()
				synctest.Test(t, func(t *testing.T) {
					m, w, root := autoLastManager(t)
					w.retryErr = tc.retryErr
					start := time.Now()
					if tc.name == "window" {
						end := start.Add(20 * time.Second)
						m.config.Seed.Block.WindowClosesAt = &end
						m.config.Seed.Block.SliceMaxSeconds = 600
					}
					job, err := m.RunBackupContext(t.Context(), nil)
					wantAttempts := 1
					if tc.retryErr != nil {
						wantAttempts++
					}
					if err != nil || job.Snapshot == nil || job.FilesBackedUp != 2 || time.Since(start) != 20*time.Second || w.attempts != wantAttempts {
						t.Fatalf("attempts=%d elapsed=%s job=%+v err=%v", w.attempts, time.Since(start), job, err)
					}
					r := job.SeedResult
					if tc.failure {
						s := job.Snapshot
						if !r.Fit || s.CoverageKind != "" || job.ErrorCount != 1 || s.IncompleteFiles != 1 || len(s.IncompleteFilePaths) != 1 || s.IncompleteFilePaths[0] != filepath.Join(root, "z-last") {
							t.Fatalf("last failure missing: result=%+v errors=%d incomplete=%v", r, job.ErrorCount, s.IncompleteFilePaths)
						}
					} else if r.Fit || job.Snapshot.CoverageKind != checkpointKind || r.StopReason != "hard_stop" || r.BytesRemaining != 4 || job.ErrorCount != 0 {
						t.Fatalf("last file not deferred: result=%+v errors=%d", r, job.ErrorCount)
					}
				})
			})
		}
	}
}

func TestAutoSliceStopRetainsJournal(t *testing.T) {
	defer SetUploadRetryDelaysForTest(0)()
	for _, tc := range []struct {
		name     string
		retryErr error
	}{
		{"cancelled", nil},
		{"retry cancelled", context.Canceled},
		{"retry failed", errors.New("could not upload file")},
		{"session ended", providers.ErrStorageSessionUnavailable},
		{"write refused", providers.ErrDestinationRefused},
	} {
		t.Run(tc.name, func(t *testing.T) {
			defer setUploadConcurrencyForTest(1)()
			synctest.Test(t, func(t *testing.T) {
				m, w, root := autoLastManager(t)
				w.retryErr = tc.retryErr
				ctx := WithSeedStop(t.Context(), func(stop func()) func() { w.stop = stop; return func() {} })
				job, err := m.RunBackupContext(ctx, nil)
				if !errors.Is(err, errBackupStopped) || job.Status != jobStatusStopped || job.Snapshot != nil || w.published.Load() || manifestPublished(w.fakeIssuer, w.id) {
					t.Fatalf("stop published: status=%s result=%+v err=%v", job.Status, job.SeedResult, err)
				}
				j, resumed, err := openSnapshotJournal(m.GetStagingDir(), journalIdentity(w, m.config.Paths), journalMaxAge)
				if err != nil {
					t.Fatal(err)
				}
				defer j.Abandon()
				if !resumed || len(j.entries) != 1 || j.entries[filepath.Join(root, "new")].BackupPath == "" {
					t.Fatalf("resumed=%t entries=%v", resumed, j.entries)
				}
			})
		})
	}
}

func TestAutoSliceInterruptedScan(t *testing.T) {
	for _, mode := range []string{"stop", "window"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m, w, _ := autoLastManager(t)
				end := time.Now().Add(time.Minute)
				m.config.Seed.Block.WindowClosesAt = &end
				ctx := WithSeedStop(t.Context(), func(stop func()) func() { w.stop = stop; return func() {} })
				job, err := m.runWithPass(ctx, nil, &streamRun{source: func(*walkSink) error {
					if mode == "stop" {
						w.stop()
					} else {
						time.Sleep(time.Until(end) + time.Second)
					}
					return errBackupStopped
				}})
				if job.Snapshot != nil || w.published.Load() || w.puts.Load() != 0 || job.SeedResult.Fit {
					t.Fatalf("published during scan: %+v", job)
				}
				if mode == "stop" {
					if !errors.Is(err, errBackupStopped) || job.Status != jobStatusStopped {
						t.Fatalf("status=%s err=%v", job.Status, err)
					}
				} else if err != nil || job.SeedResult.StopReason != "hard_stop" || !strings.Contains(job.Warning, "window closed. No backup was made") {
					t.Fatalf("result=%+v warning=%q err=%v", job.SeedResult, job.Warning, err)
				}
			})
		})
	}
}

func TestAutoSliceBudgetWithoutCheckpoint(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m, w, root := autoLastManager(t)
		// The only base entry was deleted. The only remaining upload
		// reaches its time budget, leaving no entries to publish.
		for _, name := range []string{"a", "new"} {
			if err := os.Remove(filepath.Join(root, name)); err != nil {
				t.Fatal(err)
			}
		}
		job, err := m.RunBackupContext(t.Context(), nil)
		if err != nil || job.Snapshot != nil || w.attempts != 1 || job.SeedResult.Fit || job.SeedResult.StopReason != "hard_stop" {
			t.Fatalf("job=%+v err=%v", job, err)
		}
		if !strings.Contains(job.Warning, "No backup was made") || strings.Contains(job.Warning, "window") {
			t.Fatalf("warning without a configured window: %q", job.Warning)
		}
	})
}
