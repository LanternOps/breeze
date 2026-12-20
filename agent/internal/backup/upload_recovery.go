package backup

import (
	"context"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

const uploadPlanWindowSize = 2000

// Four HEAD requests at the broker's current 100-object limit.
const recoveryWindowSize = 400

type recoveryPlanner interface {
	providers.UploadPlanner
	SeparateHeadBudget() bool
	RecoveryHits([]string) int
	PrepareRecovery(context.Context, []string) error
}

func recoveryFor(j *snapshotJournal, planner providers.UploadPlanner) recoveryPlanner {
	if j == nil || !j.resumed {
		return nil
	}
	r, _ := planner.(recoveryPlanner)
	return r
}

// A sync covers at most 512 records or three seconds of uploads.
// Allow the entire in-flight queue and one more HEAD window for margin.
// A late conditional conflict still goes through the grouped check.
type recoveryScan struct {
	planner          recoveryPlanner
	remaining, empty int
	probed           bool
}

func newRecoveryScan(p recoveryPlanner) *recoveryScan {
	return &recoveryScan{planner: p, remaining: journalSyncRecords + uploadConcurrency*uploadWindowPerWorker + recoveryWindowSize}
}

func hadRecoveryRecord(recorded []bool, i int) bool {
	return i >= 0 && i < len(recorded) && recorded[i]
}

type recoveryCandidate struct {
	key      string
	recorded bool
}

// The single prefetcher owns scan state. Recorded candidates always precede
// speculative ones because the caller located the last record in walk order.
func (s *recoveryScan) prepare(ctx context.Context, candidates []recoveryCandidate) error {
	keys := make([]string, 0, len(candidates))
	// The first HEAD response tells us how the broker accounts for HEAD.
	// A shared budget pays for at most 400 keys on this first pass. Each
	// batch (including retries) reserves its charge before it is sent.
	separate := !s.probed || s.planner.SeparateHeadBudget()
	recorded := 0
	for _, c := range candidates {
		if c.recorded {
			recorded++
		} else {
			if s.remaining == 0 || !separate {
				break
			}
			s.remaining--
		}
		keys = append(keys, c.key)
	}
	if len(keys) == 0 {
		return nil
	}
	if err := s.planner.PrepareRecovery(ctx, keys); err != nil {
		return err
	}
	s.probed = true
	tail := keys[recorded:]
	if s.planner.RecoveryHits(tail) > 0 {
		s.empty = 0
	} else {
		s.empty += len(tail)
	}
	if s.empty >= recoveryWindowSize {
		s.remaining = 0
	}
	return nil
}

// At most one HEAD window may be ahead of the consumer. Always join it
// before clearing evidence, returning a session, or starting another.
type recoveryPrefetch struct {
	scan   *recoveryScan
	done   chan error
	cancel context.CancelFunc
}

func (f *recoveryPrefetch) start(ctx context.Context, keys []recoveryCandidate) {
	if len(keys) == 0 || f.scan.remaining == 0 {
		return
	}
	// Once past the journal, brokers with shared accounting use the normal
	// conditional PUT path for the entire remaining plan.
	if !keys[0].recorded && f.scan.probed && !f.scan.planner.SeparateHeadBudget() {
		f.scan.remaining = 0
		return
	}
	ctx, f.cancel = context.WithCancel(ctx)
	ch := make(chan error, 1)
	f.done = ch
	go func() { ch <- f.scan.prepare(ctx, keys) }()
}

func (f *recoveryPrefetch) wait() error {
	if f.done == nil {
		return nil
	}
	err := <-f.done
	f.cancel()
	f.done = nil
	return err
}

func (f *recoveryPrefetch) stop() {
	if f.done != nil {
		f.cancel()
		_ = f.wait()
	}
}

// Only the ordered commit loop counts recoveries. A live-file replacement
// can supersede a successful match before the file reaches the manifest.
type recoverySummary struct {
	id                             string
	journalFiles                   int
	files, withoutRecord, uploaded int
	methods                        map[string]int
}

func (s *recoverySummary) add(method string, hadRecord bool) {
	if method == "" {
		s.uploaded++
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

// Count the journal pass separately from matches made by upload workers.
// This snapshot of the counters covers the bounded check, even when uploads
// overlap it. Later conditional writes may still find individual matches.
func (s *recoverySummary) finish() bool {
	if s.id == "" {
		return false
	}
	if s.methods == nil {
		s.methods = make(map[string]int)
	}
	if s.journalFiles > 0 {
		s.methods["checkpoint journal"] = s.journalFiles
	}
	log.Info("Breeze finished re-checking earlier uploads. Counts include files checked through the checkpoint journal.",
		"snapshotId", s.id, "filesUploaded", s.uploaded, "recoveredFiles", s.journalFiles+s.files, "resumedFiles", s.journalFiles, "withoutJournalRecord", s.withoutRecord, "verifiedBy", s.methods)
	s.id = ""
	return true
}
