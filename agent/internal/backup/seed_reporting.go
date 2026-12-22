package backup

import (
	"context"
	"crypto/sha256"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// SeedResult is local bookkeeping. Only the command builder writes wire scalars.
type SeedResult struct {
	Fit                                          bool
	Block                                        *SeedBlock
	BytesRemaining                               int64
	adoptErrors                                  int
	adoptPartial                                 bool
	adoptKept                                    []string
	StopReason                                   string
	Coverage                                     *SeedCoverage
	FilesCovered, BytesCovered                   int64
	FilesCoveredOnly                             *int64
	FilesInventoried, BytesInventoried           int64
	UnknownSubtrees, OutstandingFiles, LiveRoots int64
	Outcomes                                     seedOutcomes
}

func (r *SeedResult) finish(job *BackupJob, c *seedCheckpoint) {
	if c.autoSlice() && job.Snapshot != nil && job.Snapshot.CoverageKind == "" && (job.Status == jobStatusPartial || job.Status == jobStatusCompleted) {
		r.Fit = true
		return
	}
	r.FilesInventoried, r.BytesInventoried = c.inventoried, c.inventoryBytes
	r.UnknownSubtrees, r.OutstandingFiles = c.unknownCount, c.outstandingCount
	if job.Snapshot == nil || job.Snapshot.CoverageKind == "" {
		return
	}
	if c.reconcile != nil {
		r.BytesRemaining = c.reconcile.remaining
		if c.reconcile.keptSkipped {
			appendWarning(job, "For skipped items with earlier copies, Breeze kept the versions from the last complete backup. Check that the skipped items are available before the next backup.")
		}
		if len(c.reconcile.keptSpellings) > 0 {
			appendWarning(job, "Breeze could not check whether a selected folder is the same folder as in the last complete backup. Breeze kept the earlier versions of files that it did not find. Check that the selected folders are available before the next backup.")
		}
	}
	r.FilesCoveredOnly = new(c.filesCoveredOnly)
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

// This hint only avoids a progress scan. Coverage and merge still check
// every candidate against the current policy. Include root order because
// an anchored pattern is relative to the entry's numbered root.
func (c *seedCheckpoint) excludeFingerprint() string {
	if c == nil || c.exclude == nil {
		return ""
	}
	m := c.exclude
	patterns := slices.Clone(m.baseName)
	for i, segments := range m.relPath {
		patterns = append(patterns, fmt.Sprintf("%t/%s", m.anchored[i], strings.Join(segments, "/")))
	}
	slices.Sort(patterns)
	return fmt.Sprintf("%x", sha256.Sum256(fmt.Appendf(nil, "%t %q %q", m.caseInsensitive, c.roots, slices.Compact(patterns))))
}

// The normal seed join omits every covered live name. Count the attested
// manifest once, retaining duplicate entries just as merge does. With a
// filter or a collision, count only rows guaranteed to survive the merge.
// Reconciliation can remove or shrink any prior entry, so it reports
// confirmed current entries until merge establishes the surviving carries.
func reportSeedBase(ctx context.Context, base *baseSpool, checkpoint *seedCheckpoint, progress ProgressFn) error {
	if base.metadata == nil {
		return nil
	}
	p := RunProgress{SeedPhase: "inventorying", SeedBytesCoveredCumulative: true}
	scan := base.excluded != nil && (base.metadata.SeedExcludeFingerprint == "" || base.metadata.SeedExcludeFingerprint != checkpoint.excludeFingerprint())
	for _, bits := range base.tainted {
		if bits != 0 {
			scan = true
			break
		}
	}
	if !scan {
		p.SeedFilesCoveredOnly = base.filesOnly
		p.SeedFilesCovered, p.SeedBytesCovered = int64(base.count), base.metadata.Size
	} else {
		err := base.entries.Drain(func(raw []byte) error {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			f, n, err := decodeCheckpoint(raw, base.names.entryKey)
			if err != nil {
				return err
			}
			if n >= base.count {
				return errInvalidWalkRecord
			}
			if base.tainted.has(n) || base.excluded != nil && base.excluded(string(walkKey(raw)), f.SeedRoot) {
				return nil
			}
			p.SeedFilesCovered++
			if f.Kind != KindDir {
				p.SeedFilesCoveredOnly++
			}
			p.SeedBytesCovered += f.Size
			return nil
		})
		if err != nil {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			p.SeedBytesCoveredCumulative = false
			log.Warn("Breeze could only count part of the previous backup. The backup will continue with partial progress figures.", "error", err)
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

func (r *seedReporting) start(d *seedDispatch, provider any, block *SeedBlock) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.admission = d.seedAdmission
	// With a base, the first complete figure comes from reportSeedBase
	// (or from the merge for reconciliation). Earlier ticks are only liveness.
	r.inventory.SeedBytesCoveredCumulative = block.BaseSnapshotID == nil && block.SliceKind != "reconcile"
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
		p.SeedFilesCoveredOnly += r.inventory.SeedFilesCoveredOnly
		p.SeedFilesCovered += r.inventory.SeedFilesCovered
		p.SeedBytesCovered += r.inventory.SeedBytesCovered
		p.SeedBytesCoveredCumulative = p.SeedBytesCoveredCumulative || r.inventory.SeedBytesCoveredCumulative
	} else {
		p.SeedBytesCoveredCumulative = true
	}
	if p.SeedPhase == "inventorying" {
		r.inventory = *p
	} else {
		if p.SeedPhase == "" {
			p.SeedPhase = "inventorying"
		}
		p.SeedEntriesInventoried = r.inventory.SeedEntriesInventoried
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

func headTimeouts(provider providers.BackupProvider) int64 {
	if counter, ok := unwrapProvider(provider).(interface{ HeadTimeouts() int64 }); ok {
		return counter.HeadTimeouts()
	}
	return 0
}
