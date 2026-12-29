package backup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"testing/synctest"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type seedStopDrainSession struct {
	*checkpointSession
	checked int
}

func (s *seedStopDrainSession) SeedAdmissionError() error {
	s.checked++
	if s.checked >= 3 {
		return providers.ErrSeedObjectsLimit
	}
	return nil
}

func (s *seedStopDrainSession) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if filepath.Base(local) == "failed" {
		return providers.UploadDigest{}, errors.New("independent upload failure")
	}
	return s.checkpointSession.UploadWithDigest(ctx, local, key)
}

func TestSeedAdmissionStopDrain(t *testing.T) {
	defer setUploadConcurrencyForTest(3)()
	synctest.Test(t, func(t *testing.T) {
		m, p, root := checkpointManager(t)
		m.config.Provider = &seedStopDrainSession{checkpointSession: p}
		// Size order puts the successful file first, then a real failure,
		// then the first unadmitted file, each in a distinct directory.
		failedDir, refusedDir := filepath.Join(root, "failed-dir"), filepath.Join(root, "refused-dir")
		for _, dir := range []string{failedDir, refusedDir} {
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
		}
		failed := createTempFile(t, failedDir, "failed", "abcd")
		createTempFile(t, refusedDir, "refused", "abcde")
		job, err := m.RunBackupContext(t.Context(), nil)
		if err != nil || job.Snapshot == nil || job.seedStopReason != "objects" || job.BytesBackedUp != 3 {
			t.Fatalf("job=%+v err=%v", job, err)
		}
		s := job.Snapshot
		if s.IncompleteFiles != 1 || !slices.Equal(s.IncompleteFilePaths, []string{failed}) || job.ErrorCount != 1 {
			t.Errorf("incomplete=%d paths=%v errors=%d", s.IncompleteFiles, s.IncompleteFilePaths, job.ErrorCount)
		}
		for _, dir := range []string{failedDir, refusedDir} {
			if !slices.Contains(s.Coverage.PendingRoots, dir) {
				t.Errorf("missing %q from pending roots %v", dir, s.Coverage.PendingRoots)
			}
		}
	})
}
