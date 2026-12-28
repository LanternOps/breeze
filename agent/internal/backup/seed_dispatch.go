package backup

import (
	"context"
	"errors"
	"fmt"
	"math/bits"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

// The inventory owns admission order. Join its pending ordinals with the
// fidelity walk by snapshot label, before assigning object claims. Directories
// have no inventory record or transfer and retain their stable walk order.
type seedOrder struct {
	labels *extsort.Sorter
	count  uint64
	// One counter per power-of-two size class, including zero.
	remaining [64]uint64
}

func (o *seedOrder) countFile(size int64) {
	o.remaining[bits.Len64(uint64(max(size, 0)))]++
}

func (o *seedOrder) visit(r seedinventory.Record) error {
	o.count++
	return o.labels.Add(walkOrder.AppendUint64(spoolKey(r.Path), o.count))
}

func (o *seedOrder) reorder(ctx context.Context, p streamPass, s *decisionSpool) (err error) {
	old := s.sorted
	defer func() { err = errors.Join(err, old.Close()) }()
	s.sorted = p.dir.New(p.budget, func(a, b []byte) bool { return walkOrder.Uint64(a) < walkOrder.Uint64(b) })
	s.ranked = true
	s.count = 0
	add := func(rank uint64, raw []byte) error {
		s.count++
		return s.sorted.Add(append(walkOrder.AppendUint64(nil, rank), raw...))
	}
	type row struct {
		label string
		raw   []byte
		file  backupFile
	}
	walk := func(yield func(row) error) error {
		return old.Drain(func(raw []byte) error {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			d, err := decodeDecision(raw)
			if err != nil {
				return err
			}
			if d.file.kind == KindDir {
				return add(0, raw)
			}
			label := d.file.snapshotPath
			if !strings.Contains(label, "/") {
				label += "/" + filepath.Base(d.file.sourcePath)
			}
			return yield(row{label, raw, d.file})
		})
	}
	lookup, finish := orderedMatch(ctx, walk, func(r row) string { return r.label })
	defer finish(&err)
	err = o.labels.Drain(func(record []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		label := string(walkKey(record))
		if label == "" || len(record) != len(label)+12 {
			return errInvalidWalkRecord
		}
		match, err := lookup(label)
		if err != nil {
			return err
		}
		if match == nil {
			// A cached selection may outlive a readable source. Do not silently
			// count a missing walk row as covered or try to open an inventory path.
			live := p.seed.liveDirectory(label)
			if live == "" {
				return errInvalidWalkRecord
			}
			// A later slice replays a frozen inventory. Absence there
			// isn't an upload failure. Let the fresh walk settle it.
			if p.seed.coverage.Ordinal > 1 {
				return nil
			}
			return p.seed.outstanding(backupFile{sourcePath: live, snapshotPath: label}, "unreadable")
		}
		rank := walkOrder.Uint64(record[4+len(label):]) + 1
		// Use the live size even when the inventory came from an older slice.
		o.countFile(match.file.size)
		if key := p.seed.crashes.deferred; key != "" && journalLookupKey(match.file) == key {
			rank = 1
			prior, err := p.seed.crashes.lookup(key)
			if err != nil {
				return err
			}
			// Give ordinary files one slice first, even when this file
			// would naturally lead the inventory. Alone it still runs.
			if prior.Windows > 0 && prior.WindowOrdinal+1 >= p.seed.coverage.Ordinal {
				rank = ^uint64(0)
				p.seed.dispatch.skipped = key
			}
		}
		return add(rank, match.raw)
	})
	if err == nil {
		// Flush trailing directories. All snapshot labels begin with path_.
		_, err = lookup("\xff")
	}
	return err
}

// File work has its own cancellation domain. A pause cancels even a blocked
// PUT, but the lease, multipart cleanup and merge still have a live parent.
type seedDispatch struct {
	*seedAdmission
	work, publish  context.Context
	cancel, finish context.CancelFunc
	request        sync.Once
	grace          time.Duration
	order          *seedOrder
	reason         string
}

func startSeedDispatch(ctx context.Context, b *SeedBlock, provider providers.BackupProvider) (*seedDispatch, func()) {
	d := &seedDispatch{seedAdmission: newSeedAdmission(b, unwrapProvider(provider), time.Now), grace: time.Duration(b.StopPublishSeconds) * time.Second}
	if d.grace <= 0 {
		d.grace = 15 * time.Minute
	}
	d.publish, d.finish = context.WithCancel(ctx)
	d.work, d.cancel = context.WithCancel(d.publish)
	if b.AutoSlice {
		// Stop requests already cancel the parent run.
		return d, func() { d.cancel(); d.finish() }
	}
	unregister := registerSeedStop(ctx, func() {
		d.request.Do(func() {
			d.cancel()
			timer := time.AfterFunc(d.grace, d.finish)
			context.AfterFunc(d.publish, func() { timer.Stop() })
		})
	})
	return d, func() { unregister(); d.cancel(); d.finish() }
}

// Recheck wall time on wake even when the platform pauses monotonic timers
// during sleep. A newly dedicated file can extend the ordinary deadline.
func (d *seedDispatch) watch() func() {
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			if d.expired() != "" {
				d.cancel()
				return
			}
			timer := time.NewTimer(min(time.Second, d.deadline().Sub(d.now())))
			select {
			case <-timer.C:
			case <-stop:
				timer.Stop()
				return
			case <-d.work.Done():
				timer.Stop()
				return
			}
		}
	}()
	return func() { close(stop); <-done }
}

var errSliceEnd = errors.New("seed file pass ended")

func (d *seedDispatch) interrupted() string {
	if reason := d.expired(); reason != "" {
		return reason
	}
	if d.work.Err() != nil {
		return "stop_requested"
	}
	return ""
}

func seedReportPath(key string) string {
	if !utf8.ValidString(key) {
		return fmt.Sprintf("%+q", key)
	}
	return key
}

func (c *seedCheckpoint) outstanding(file backupFile, reason string) error {
	key := journalLookupKey(file)
	prior, err := c.crashes.lookup(key)
	if err != nil {
		return err
	}
	if prior.LongestWindow > 0 {
		if c.named == nil {
			c.named = map[string]bool{}
		}
		c.named[key] = true
	}
	if err := c.crashes.record(key, reason); err != nil {
		return err
	}
	c.outstandingCount++
	c.outstandingWhy = reason
	if len(c.coverage.Outstanding) < coverageSampleLimit {
		c.coverage.Outstanding = append(c.coverage.Outstanding, SeedOutstanding{Path: seedReportPath(key), Reason: reason})
	}
	return nil
}

// The inventory has multiple ascending runs. A smaller class can still
// follow a large file. Use each class lower bound, including the separate
// large-transfer estimate, without retaining paths in memory.
func (d *seedDispatch) canLookAhead() bool {
	remaining := d.deadline().Sub(d.now()).Seconds()
	for _, size := range d.inFlight {
		remaining -= d.cost(size)
	}
	if remaining <= d.cost(0) {
		return false
	}
	if d.order == nil {
		return true
	}
	for class, count := range d.order.remaining {
		if count == 0 {
			continue
		}
		lower := int64((uint64(1) << class) >> 1)
		if d.cost(lower) < remaining || lower == uploadStagedBytesBudget && d.cost(lower+1) < remaining {
			return true
		}
	}
	return false
}

// uploadVerdict is why a file is not uploaded in this series, or whether it
// was put off.
func (c *seedCheckpoint) uploadVerdict(key string) (reason string, putOff bool, err error) {
	item, err := c.crashes.lookup(key)
	// A storage-side permission error or missing directory must never retire
	// source files for the remainder of a series.
	// Retry unreadable files against the fresh view at reconciliation.
	if c.reconcile != nil && item.Reason == "unreadable" {
		item.Reason = ""
	}
	return item.Reason, item.Reason == "" && item.putOff(), err
}

func (c *seedCheckpoint) outstandingError(file backupFile) error {
	why := map[string]string{
		"set_aside_after_crashes": "the backup was interrupted repeatedly while this file was being uploaded",
		"too_large_for_session":   "it takes longer to upload than one run allows",
		"unreadable":              "it could not be read or uploaded",
	}[c.outstandingWhy]
	return fmt.Errorf("%s was left out: %s", seedReportPath(journalLookupKey(file)), why)
}

func (c *seedCheckpoint) selectFile(d fileDecision) (bool, error) {
	run := c.dispatch
	f := d.file
	key := journalLookupKey(f)
	// References and metadata need no more storage requests. Even a
	// deadline reached by the last successful PUT need not defer them.
	if run.autoSlice && d.kind != slotUpload {
		return true, nil
	}
	if run.reason != "" {
		return false, errSliceEnd
	}
	if reason := run.interrupted(); reason != "" {
		run.reason = reason
		return false, errSliceEnd
	}
	if run.order != nil && f.kind != KindDir {
		class := bits.Len64(uint64(max(f.size, 0)))
		if run.order.remaining[class] > 0 {
			run.order.remaining[class]--
		}
	}
	if !utf8.ValidString(key) || !utf8.ValidString(f.snapshotPath) {
		return false, c.outstanding(f, "unreadable")
	}
	if d.kind != slotUpload {
		return true, nil
	}
	if run.autoSlice {
		// A prior series cannot settle a file in this fresh comparison.
		if why := run.decide(f.size, false, key == run.deferred); why != "" {
			run.reason = why
			return false, errSliceEnd
		}
		return true, nil
	}
	reason, putOff, err := c.uploadVerdict(key)
	if err != nil {
		return false, err
	}
	if reason != "" {
		return false, c.outstanding(f, reason)
	}
	if putOff && !c.lastTries && key != c.lead {
		return false, c.hold(d)
	}
	if key == run.skipped && key == run.deferred {
		if run.admitted {
			c.pending(f)
			run.skipReason = "slice_time"
			return false, nil
		}
		run.skipped = ""
	}
	// A last try starts even if the time looks too short. A file that takes
	// the helper down does it there, after everything else is stored.
	switch why := run.decide(f.size, false, key == run.deferred || c.lastTries); why {
	case "too_large_for_session":
		return false, c.outstanding(f, why)
	case "":
	case "slice_time", "session_time":
		if late, err := c.missedTurn(f); err != nil {
			return false, err
		} else if late {
			return false, c.hold(d)
		}
		if run.skipped == "" {
			run.skipped, run.skipReason = key, why
		}
		if run.canLookAhead() {
			c.pending(f)
			return false, nil
		}
		run.reason = why
		return false, errSliceEnd
	default:
		run.reason = why
		return false, errSliceEnd
	}
	return true, nil
}

func (out fileUploadOutcome) committed() bool {
	return out.err == nil && !out.stopped && out.endRun == nil && out.sourceGone == nil && out.writerStillActive == nil
}

func (c *seedCheckpoint) settle(f backupFile, out fileUploadOutcome) error {
	run := c.dispatch
	if run.dedicated {
		defer run.finishDedicated()
	}
	leads := c.lead != "" && journalLookupKey(f) == c.lead
	if out.committed() {
		c.lastStored = c.lastTries || leads
		if !c.lastStored {
			return c.crashes.forget(journalLookupKey(f))
		}
		return nil
	}
	// Ordinary workers mark a cancelled request as stopped. An independent
	// failure may have finished before a pause and waited for an earlier slot.
	if run.autoSlice && out.err != nil && !out.stopped {
		return nil
	}
	if reason := run.interrupted(); reason != "" && (out.stopped || run.work.Err() != nil) && out.writerStillActive == nil && out.sourceGone == nil && out.endRun == nil {
		run.reason = reason
		stopped := reason == "stop_requested"
		if run.dedicated && !stopped && run.now().Sub(run.dedicatedStart) >= run.dedicatedBudget ||
			run.dedicated && stopped && c.reconcile != nil && (c.lastTries || leads) {
			before := c.outstandingCount
			if err := c.exhaustedAllowance(f, stopped); err != nil {
				return err
			}
			// A file that is given up is no work for the next slice. The end
			// of the allowance keeps this one from closing the series.
			if run.autoSlice || c.outstandingCount == before {
				c.deferFile(f)
			}
			return nil
		}
		c.deferFile(f)
		// One that went first lets the others go first in the next slice.
		if !leads && (run.dedicated || !stopped && run.skipped == "") {
			run.skipped = journalLookupKey(f)
		}
		if reason == "hard_stop" && run.rate() == 0 && f.size > 0 {
			return c.crashes.saveRate(run.retryRate(f.size))
		}
		return nil
	}
	// Only file skips count. Slice cancellation, loss of the source view and
	// session-wide failures have their own outcomes. A per-file deadline
	// (normally converted to a plain error by the worker) does count.
	if out.err == nil || out.stopped || out.sourceGone != nil || out.endRun != nil || out.writerStillActive != nil ||
		errors.Is(out.err, context.Canceled) || errors.Is(out.err, errBackupStopped) {
		return nil
	}
	if seedSourceMissing(out.err, f.sourcePath) {
		if c.reconcile != nil {
			return c.outstanding(f, "unreadable")
		}
		return nil
	}
	// The worker has already retried when useful. Count consecutive slice ordinals,
	// including at most one failure per slice even on helper restart.
	key := journalLookupKey(f)
	prior, err := c.crashes.lookup(key)
	ordinal := c.coverage.Ordinal
	if err != nil {
		return err
	}
	if prior.Reason == "unreadable" {
		// A failed reconciliation retry is still outstanding in this view.
		return c.outstanding(f, prior.Reason)
	}
	if prior.Reason != "" || prior.Ordinal == ordinal {
		return nil
	}
	failures := 1
	if prior.Ordinal == ordinal-1 {
		failures += prior.Failures
	}
	if failures >= 3 {
		return c.outstanding(f, "unreadable")
	}
	prior.Path, prior.Ordinal, prior.Failures = []byte(key), ordinal, failures
	return c.crashes.appendRecord(prior)
}

// A full session settles the file immediately. Shorter window or slice
// limits count only after the entire allowance was used. Three such attempts
// settle it, restarting at one if the new allowance exceeds 1.5x the longest.
// What other files left of a window is no such attempt. It only shows that the
// file needs longer than that. A clean stop shows the same. It counts as an
// attempt if the file had about as long as ever before, so a planned restart
// at the same hour ends this, and one early stop costs nothing.
func (c *seedCheckpoint) exhaustedAllowance(f backupFile, stopped bool) error {
	run := c.dispatch
	had := run.dedicatedBudget
	if stopped {
		had = max(1, run.now().Sub(run.dedicatedStart))
	} else if run.fullSession {
		return c.outstanding(f, "too_large_for_session")
	}
	key := journalLookupKey(f)
	prior, err := c.crashes.lookup(key)
	if err != nil {
		return err
	}
	prior = prior.at(f.size)
	if key != c.lead {
		run.skipped = key
	}
	if !run.shared && (!stopped || nearly(had, prior.LongestWindow)) {
		if had-prior.LongestWindow > prior.LongestWindow/2 {
			prior.Windows = 0
		}
		prior.Windows++
	}
	if stopped {
		prior.Stops++
	}
	prior.Path = []byte(key)
	prior = c.hadTurn(prior, stopped)
	if prior.Windows >= 3 || prior.Turns >= maxTurns {
		run.skipped = ""
		return c.outstanding(f, prior.givenUp())
	}
	if had > prior.LongestWindow || prior.Size == 0 {
		prior.LongestWindow, prior.Size = max(prior.LongestWindow, had), f.size
	}
	return c.crashes.appendRecord(prior)
}

func seedSourceMissing(err error, source string) bool {
	return errors.Is(err, os.ErrNotExist) && seedSourceFailure(err, source)
}

func seedSourceFailure(err error, source string) bool {
	// On Windows ERROR_BAD_NETPATH also matches fs.ErrNotExist, but
	// a disconnected share should keep its full retry.
	if runtime.GOOS == "windows" && errors.Is(err, syscall.Errno(53)) {
		return false
	}
	policy, _ := classifyUploadFailure(err, source)
	return policy != retryAfterDefaultDelay
}

// dispatchBatch consumes the ordinary spooled plan one resolve at a time.
// Each grant is drained before replacement. A flight marker covers at most
// one worker window within that grant, including queued small files.
func (c *seedCheckpoint) dispatchBatch(ctx context.Context, batch []fileDecision, planner providers.UploadPlanner, window int, visit func(fileDecision) error, flush func() error) error {
	for len(batch) > 0 {
		if c.stop != nil {
			return c.stop
		}
		n, plan, err := c.nextSeedPlan(batch, planner, window)
		if err != nil {
			return err
		}
		if planner != nil && len(plan) > 0 {
			planner.PrepareUploads(plan)
		}
		grant := batch[:n]
		batch = batch[n:]
		for len(grant) > 0 {
			part := grant[:min(window, len(grant))]
			grant = grant[len(part):]
			if err := c.runFlight(ctx, part, len(plan) > 0, visit, flush); err != nil {
				return err
			}
			if c.stop != nil {
				return c.stop
			}
		}
	}
	return nil
}

func (c *seedCheckpoint) nextSeedPlan(batch []fileDecision, planner providers.UploadPlanner, window int) (int, []providers.PlannedUpload, error) {
	run := c.dispatch
	limit := window
	if p, ok := planner.(interface{ SeedPlanLimit() int }); ok {
		limit = p.SeedPlanLimit()
		// Before measuring throughput, risk only one worker window.
		if run.files == 0 {
			limit = min(window, limit)
		}
	}
	var plan []providers.PlannedUpload
	remaining := run.deadline().Sub(run.now()).Seconds()
	var seconds float64
	var firstSize int64
	windowEnd := 0
	n := 0
	for _, d := range batch {
		if d.kind == slotUpload {
			key := journalLookupKey(d.file)
			reason, putOff, err := c.uploadVerdict(key)
			if err != nil {
				return 0, nil, err
			}
			if reason != "" || putOff && key != c.lead || !utf8.ValidString(key) || !utf8.ValidString(d.file.snapshotPath) {
				if n == 0 {
					n++
				}
				break
			}
			if limit == 0 {
				if n > 0 {
					break
				}
				run.reason = run.check()
				return 0, nil, errSliceEnd
			}
			suspect := c.crashes.suspect(key)
			if suspect && n > 0 {
				break
			}
			// During bootstrap sample similarly sized files together. A size
			// jump needs the first observation before deciding on a dedicated slice.
			if len(plan) == 0 {
				firstSize = d.file.size
			}
			if len(plan) > 0 && run.files == 0 && d.file.size/max(1, firstSize) > int64(max(1, uploadConcurrency)) {
				break
			}
			// Do not spend a resolve grant on a file we will skip.
			if len(plan) == 0 && run.files > 0 && run.cost(d.file.size) >= remaining {
				n++
				break
			}
			seconds += run.cost(d.file.size)
			if len(plan) > 0 && seconds >= remaining {
				break
			}
			plan = append(plan, providers.PlannedUpload{LocalPath: d.file.sourcePath, Key: d.key})
			if len(plan) == window {
				windowEnd = n + 1
			}
			if suspect || len(plan) >= limit || key == run.deferred || run.needsDedicated(d.file.size, run.now()) {
				n++
				break
			}
		}
		n++
	}
	// Near the deadline, remeasure after each worker window. Use a
	// full resolve batch only with room for another at the observed rate.
	if len(plan) > window && seconds*2 >= remaining {
		return windowEnd, plan[:window], nil
	}
	return n, plan, nil
}

// Keep a single coordinator for settlement, pending positions and the
// bounded outstanding sample. Uploads may finish in any order.
func (c *seedCheckpoint) runFlight(ctx context.Context, part []fileDecision, marked bool, visit func(fileDecision) error, flush func() error) error {
	var keys []string
	for _, d := range part {
		if d.kind == slotUpload && marked {
			keys = append(keys, journalLookupKey(d.file))
		}
	}
	if len(keys) > 0 {
		if err := c.crashes.begin(keys...); err != nil {
			return err
		}
	}
	var err error
	for _, d := range part {
		if ctx.Err() != nil {
			err = errBackupStopped
			break
		}
		if err = visit(d); err != nil {
			break
		}
	}
	if err == nil || errors.Is(err, errSliceEnd) || seedBudgetStop(err) {
		if drainErr := flush(); drainErr != nil {
			err = drainErr
		}
	}
	if len(keys) > 0 {
		if endErr := c.crashes.end(); endErr != nil {
			return endErr
		}
		// Only without the marker. Ending in between must not count as a crash
		// on top of the stop.
		if c.cut != nil {
			if cutErr := c.countCutOff(); cutErr != nil {
				log.Warn("Breeze could not save that the last try of a file was stopped. The file may be tried more often than usual.", "error", cutErr.Error())
			}
		}
	}
	if err == nil && len(keys) == 1 && (c.lastTries || keys[0] == c.lead) {
		c.lead = ""
		if c.lastStored {
			return c.crashes.forget(keys[0])
		}
	}
	return err
}
