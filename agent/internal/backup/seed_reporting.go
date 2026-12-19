package backup

import (
	"context"
	"sync"
	"time"
)

// SeedResult is local bookkeeping. Only the command builder writes wire scalars.
type SeedResult struct {
	Block                                        *SeedBlock
	BytesRemaining                               int64
	adoptErrors                                  int
	adoptPartial                                 bool
	StopReason                                   string
	Coverage                                     *SeedCoverage
	FilesCovered, BytesCovered                   int64
	FilesInventoried, BytesInventoried           int64
	UnknownSubtrees, OutstandingFiles, LiveRoots int64
	Outcomes                                     seedOutcomes
}

func (r *SeedResult) finish(job *BackupJob, c *seedCheckpoint) {
	r.FilesInventoried, r.BytesInventoried = c.inventoried, c.inventoryBytes
	r.UnknownSubtrees, r.OutstandingFiles = c.unknownCount, c.outstandingCount
	if job.Snapshot == nil || job.Snapshot.CoverageKind == "" {
		return
	}
	if c.reconcile != nil {
		r.BytesRemaining = c.reconcile.remaining
	}
	r.published(job.Snapshot, job.FilesBackedUp, c.outcomes)
}

func (r *SeedResult) published(snapshot *Snapshot, count int, outcomes seedOutcomes) {
	r.Coverage = snapshot.Coverage
	r.FilesCovered, r.BytesCovered = int64(count), snapshot.Size
	r.Outcomes = outcomes
	for _, view := range r.Coverage.RootViews {
		if view == "live" {
			r.LiveRoots++
		}
	}
}

// The normal seed join omits every covered live name. Count the attested
// manifest once, retaining duplicate entries just as merge does. With a
// filter or a collision, count only rows guaranteed to survive the merge.
// Reconciliation can remove or shrink any prior entry, so it reports
// confirmed current entries until merge establishes the surviving carries.
func reportSeedBase(ctx context.Context, base *baseSpool, progress ProgressFn) error {
	if base.metadata == nil {
		return nil
	}
	p := RunProgress{SeedPhase: "inventorying"}
	scan := base.excluded != nil
	for _, bits := range base.tainted {
		if bits != 0 {
			scan = true
			break
		}
	}
	if !scan {
		p.SeedFilesCovered, p.SeedBytesCovered = int64(base.count), base.metadata.Size
	} else {
		err := base.entries.Drain(func(raw []byte) error {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			f, n, err := decodeCheckpoint(raw)
			if err != nil {
				return err
			}
			if n >= base.count {
				return errInvalidWalkRecord
			}
			if base.tainted.has(n) || base.excluded != nil && base.excluded(journalEntryKey(f), f.SeedRoot) {
				return nil
			}
			p.SeedFilesCovered++
			p.SeedBytesCovered += f.Size
			return nil
		})
		if err != nil {
			return err
		}
	}
	progress(p)
	return nil
}

// The scan keepalive and inventory callback share one serialized view.
// Sample session counters only when an existing report is being sent.
type seedReporting struct {
	mu        sync.Mutex
	admission *seedAdmission
	budget    interface{ SeedBudgetRemaining() (int64, int64) }
	inventory RunProgress
}

func (r *seedReporting) start(d *seedDispatch, provider any) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.admission = d.seedAdmission
	r.budget, _ = provider.(interface{ SeedBudgetRemaining() (int64, int64) })
}

func (r *seedReporting) fill(p *RunProgress) {
	a := r.admission
	if a == nil {
		return
	}
	// Inventory and its keepalives carry the base forward. The file pass
	// supplies additions until publication switches to the merged totals.
	if p.SeedPhase != "publishing" {
		p.SeedFilesCovered += r.inventory.SeedFilesCovered
		p.SeedBytesCovered += r.inventory.SeedBytesCovered
	}
	if p.SeedPhase == "inventorying" {
		r.inventory = *p
	} else {
		if p.SeedPhase == "" {
			p.SeedPhase = "inventorying"
		}
		p.SeedFilesInventoried, p.SeedBytesInventoried = r.inventory.SeedFilesInventoried, r.inventory.SeedBytesInventoried
		p.SeedInventoryComplete = r.inventory.SeedInventoryComplete
	}
	p.SliceSecondsLeft = a.secondsLeft()
	if r.budget != nil {
		p.SliceCallsLeft, p.SliceObjectsLeft = r.budget.SeedBudgetRemaining()
	}
}

// The slice clock starts on first admission. Before then the walk can
// consume the window and session, but the full slice span is still available.
func (a *seedAdmission) secondsLeft() int64 {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now()
	stop, session := a.limits(now)
	left := session.Sub(now)
	if !stop.IsZero() {
		left = min(left, stop.Sub(now))
	}
	if a.started.IsZero() {
		left = min(left, a.span)
	}
	return max(0, int64(left/time.Second))
}
