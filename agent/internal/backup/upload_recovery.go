package backup

import (
	"context"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// Four HEAD requests at the broker's current 100-object limit.
const recoveryWindowSize = 400

type recoveryPlanner interface {
	providers.UploadPlanner
	PrepareRecovery(context.Context, []string) error
}

func recoveryFor(j *snapshotJournal, planner providers.UploadPlanner) recoveryPlanner {
	if j == nil || !j.resumed {
		return nil
	}
	r, _ := planner.(recoveryPlanner)
	return r
}

func prepareRecoveryWindow(ctx context.Context, r recoveryPlanner, plan []providers.PlannedUpload) error {
	keys := make([]string, len(plan))
	for i, e := range plan {
		keys[i] = e.Key
	}
	return r.PrepareRecovery(ctx, keys)
}

// Only the ordered commit loop counts recoveries. A live-file replacement
// can supersede a successful match before the file reaches the manifest.
type recoverySummary struct {
	files, withoutRecord int
	methods              map[string]int
}

func (s *recoverySummary) add(method string, hadRecord bool) {
	if method == "" {
		return
	}
	if s.methods == nil {
		s.methods = make(map[string]int)
	}
	s.files++
	if !hadRecord {
		s.withoutRecord++
	}
	s.methods[method]++
}

func (s *recoverySummary) finish(ctx context.Context, r recoveryPlanner, id string) {
	_ = r.PrepareRecovery(ctx, nil)
	log.Info("Breeze finished checking stored copies against the current file sizes and content",
		"snapshotId", id, "recoveredFiles", s.files, "withoutJournalRecord", s.withoutRecord, "verifiedBy", s.methods)
}
