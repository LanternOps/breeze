package backup

import (
	"cmp"
	"context"
	"errors"
	"slices"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// A file that was in flight at two abnormal ends in a row waits until a
// closing part has stored everything else, and gets its last try there. That
// is over with a crash or with the file stored. If only the time ends it, the
// file has shown that it needs more than the others left of the window. Then
// it goes first in the next part that is longer than any it has failed in.
// Cut off there, it stands back again, so other files wait for one part only.
//
// A large file that was never interrupted can miss its turn as well: other
// files change every night, come first in the walk and leave too little time.
// Skipped in two parts in a row it waits in the same way. That is no crash.

// maxTurns bounds how long a file that was put off can keep a series open. The
// server counts only parts without progress in a row, and other files that come
// and go, or a file that changes its own size, look like progress. A part in
// which others left the file no time is not one of its turns.
const maxTurns = 10

// Held decisions stay in memory with their claimed object keys. Files beyond
// this wait for another slice, after these have been stored or given up.
const maxHeldUploads = 64

type heldUpload struct {
	fileDecision
	tries outstandingRecord
}

func (c *seedCheckpoint) hold(d fileDecision) error {
	if len(c.held) == maxHeldUploads {
		c.pending(d.file)
		return nil
	}
	tries, err := c.crashes.lookup(journalLookupKey(d.file))
	if err != nil {
		return err
	}
	c.held = append(c.held, heldUpload{d, tries.at(d.file.size)})
	return nil
}

// missedTurn notes that a closing part had too little time left for a large
// file, one that takes a hundredth of the part or more. The file is late if it
// was also skipped or cut off in the part before.
func (c *seedCheckpoint) missedTurn(file backupFile) (late bool, err error) {
	if c.whole == 0 || c.lastTries || c.skips == maxHeldUploads {
		return false, nil
	}
	if takes := c.dispatch.transfer(file.size); takes == 0 || takes < c.whole.Seconds()/100 || !c.dispatch.tooShort(file.size) {
		return false, nil
	}
	key, ordinal := journalLookupKey(file), c.coverage.Ordinal
	item, err := c.crashes.lookup(key)
	if err != nil || item.Skipped == ordinal || item.putOff() {
		return false, err
	}
	c.skips++
	item.Late = key == c.crashes.deferred || item.Skipped > 0 && item.Skipped == ordinal-1
	item.Path, item.Skipped = []byte(key), ordinal
	return item.Late, c.crashes.appendRecord(item.inert())
}

// hadTurn counts the part for a file that was put off, once if the part runs
// again: the file was tried, or the whole part was too short for it. A stop can
// end the part before it is published, and then it runs again with the same
// number. So each stopped try counts.
func (c *seedCheckpoint) hadTurn(r outstandingRecord, stopped bool) outstandingRecord {
	if c.reconcile != nil && r.putOff() && (stopped || r.WindowOrdinal != c.coverage.Ordinal) {
		r.Turns++
	}
	r.WindowOrdinal = c.coverage.Ordinal
	return r
}

// cutOff is for an upload that ends because the whole run does: the service
// stops, the computer goes down or the agent is gone. Nothing is published, and
// settle never sees the file. An upload that a requested stop ended goes there,
// and so does one whose storage session ended while the agent was still there.
func (c *seedCheckpoint) cutOff(f backupFile) {
	if c == nil || c.dispatch == nil || c.reconcile == nil || !c.dispatch.dedicated {
		return
	}
	if c.lastTries || c.lead != "" && journalLookupKey(f) == c.lead {
		c.cut = &f
	}
}

// countCutOff puts such a try on disk. The process may have only seconds left.
func (c *seedCheckpoint) countCutOff() error {
	defer func() { c.cut = nil }()
	if err := c.exhaustedAllowance(*c.cut, true); err != nil {
		return err
	}
	if err := c.crashes.log.Sync(); err != nil {
		return err
	}
	// As after any part, the file and the others take turns in going first.
	return c.crashes.saveAdmission(c.dispatch.seedAdmission)
}

// wholeTooShort is for a file that not even the whole part is long enough for.
// That must end as well, although it is not tried.
func (c *seedCheckpoint) wholeTooShort(d heldUpload) (givenUp bool, err error) {
	if c.whole == 0 || d.tries.worthTrying(c.whole, c.longest) {
		return false, nil
	}
	key := journalLookupKey(d.file)
	item, err := c.crashes.lookup(key)
	if err != nil {
		return false, err
	}
	if item = c.hadTurn(item, false); item.Turns >= maxTurns {
		return true, c.crashes.record(key, item.givenUp())
	}
	return false, c.crashes.appendRecord(item)
}

// uploadHeld gives every file that was put off its last try, one at a time,
// once nothing else is left to upload. Earlier slices of a first backup leave
// that to the closing part, unless there is nothing else to publish at all.
// Otherwise no part would ever follow.
func (c *seedCheckpoint) uploadHeld(ctx context.Context, planner providers.UploadPlanner, visit func(fileDecision) error, flush func() error) error {
	run := c.dispatch
	if len(c.held) == 0 || c.stop != nil || run.reason != "" || run.skipReason != "" ||
		c.reconcile == nil && (c.committed > 0 || c.coverage.Ordinal > 1) {
		return nil
	}
	c.lastTries = true
	defer func() { c.lastTries = false }()
	// A small file does not wait behind one that never fits or that takes the
	// helper down.
	slices.SortStableFunc(c.held, func(a, b heldUpload) int { return cmp.Compare(a.file.size, b.file.size) })
	// All others are stored, so the first one left may go first next time.
	leave := func(d heldUpload) {
		if run.skipped == "" {
			run.skipped = journalLookupKey(d.file)
		}
	}
	for len(c.held) > 0 {
		d := c.held[0]
		if !d.tries.worthTrying(run.available(), c.longest) {
			if givenUp, err := c.wholeTooShort(d); err != nil {
				return err
			} else if givenUp {
				// Names it in the job, like any file that was given up.
				if err := visit(d.fileDecision); err != nil {
					return err
				}
				c.held = c.held[1:]
				continue
			}
			leave(d)
			run.skipReason = "slice_time"
			c.pending(d.file)
			c.held = c.held[1:]
			continue
		}
		if p, ok := planner.(interface{ SeedPlanLimit() int }); ok && p.SeedPlanLimit() == 0 {
			leave(d)
			run.reason = run.check()
			return errSliceEnd
		}
		if planner != nil {
			planner.PrepareUploads([]providers.PlannedUpload{{LocalPath: d.file.sourcePath, Key: d.key}})
		}
		run.beginAlone()
		c.lastStored = false
		if err := c.runFlight(ctx, []fileDecision{d.fileDecision}, true, visit, flush); err != nil {
			if errors.Is(err, errSliceEnd) {
				leave(d)
			}
			return err
		}
		c.held = c.held[1:]
		if c.stop != nil {
			return c.stop
		}
	}
	return nil
}

// allStored reports that the last file of the series was stored and nothing is
// left. Its upload may have used up the share of this slice, which would leave
// the series open for files that changed in the meantime.
func (c *seedCheckpoint) allStored() bool {
	return c.lastStored && c.reconcile != nil && !c.reconcile.pending && len(c.held) == 0 && c.stop == nil && c.dispatch.reason == "" && c.dispatch.skipReason == ""
}

// unvisited counts an upload that a closing part did not reach. One that was
// given up is not work for the next part.
func (c *seedCheckpoint) unvisited(file backupFile) error {
	reason, _, err := c.uploadVerdict(journalLookupKey(file))
	if err != nil {
		return err
	}
	if reason != "" {
		return c.outstanding(file, reason)
	}
	c.pending(file)
	return nil
}

// pendHeld leaves what this slice did not try to the next one.
func (c *seedCheckpoint) pendHeld() {
	for _, d := range c.held {
		c.pending(d.file)
	}
	c.held = nil
}

// chooseLead moves the file that waited behind all others to the front of the
// closing part. The walk could reach it last, with the window half gone.
func (c *seedCheckpoint) chooseLead(ctx context.Context, p streamPass, s *decisionSpool) (err error) {
	if c.reconcile == nil || c.autoSlice() || c.dispatch == nil || c.stop != nil {
		return nil
	}
	left, stuck := c.crashes.progress.before(c.coverage.Ordinal)
	available := c.dispatch.available()
	c.whole, c.longest = available, max(available, c.crashes.progress.longest())
	key := c.crashes.deferred
	if key == "" {
		return nil
	}
	if reason, putOff, err := c.uploadVerdict(key); err != nil || reason != "" || !putOff {
		return err
	}
	item, err := c.crashes.lookup(key)
	if err != nil {
		return err
	}
	size := int64(-1)
	errFound := errors.New("found")
	if err := s.each(ctx, func(_ uint64, d fileDecision) error {
		if d.kind == slotUpload && journalLookupKey(d.file) == key {
			size = max(0, d.file.size)
			return errFound
		}
		return nil
	}); err != nil && !errors.Is(err, errFound) {
		return err
	}
	// In the last part before the server stops the series, giving this file up
	// must leave less work than before, even if the others did not get their
	// turn.
	if size < 0 || !item.at(size).worthTrying(available, c.longest) ||
		stuck+1 >= partsWithoutProgress && s.plannedBytes-size >= left {
		return nil
	}
	old := s.sorted
	defer func() { err = errors.Join(err, old.Close()) }()
	s.sorted = p.dir.New(p.budget, func(a, b []byte) bool { return walkOrder.Uint64(a) < walkOrder.Uint64(b) })
	s.ranked = true
	var rank uint64
	return old.Drain(func(raw []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		d, err := decodeDecision(raw)
		if err != nil {
			return err
		}
		rank++
		at := rank
		if c.lead == "" && d.kind == slotUpload && journalLookupKey(d.file) == key {
			c.lead, at = key, 0
		}
		return s.sorted.Add(append(walkOrder.AppendUint64(nil, at), raw...))
	})
}

// The server stops a series after so many closing parts in a row in which the
// work left did not shrink. See promotionFields in backupSeedPromotion.ts.
const partsWithoutProgress = 3

// seedProgress counts like the server. It keeps the counts from before its
// slice too, for a slice that runs again.
type seedProgress struct {
	Ordinal           int
	Left, PriorLeft   int64 // -1 before the first closing part
	Stuck, PriorStuck int
	Longest           time.Duration
}

func (p *seedProgress) before(ordinal int) (left int64, stuck int) {
	switch {
	case p == nil || p.Ordinal > ordinal:
		return -1, 0
	case p.Ordinal == ordinal:
		return p.PriorLeft, p.PriorStuck
	}
	return p.Left, p.Stuck
}

func (p *seedProgress) longest() time.Duration {
	if p == nil {
		return 0
	}
	return p.Longest
}

// keepMoving runs when a closing part leaves work behind. A file that had its
// try, ran out of time and is still waiting must not stop the whole series: a
// first backup has no ordinary backups beside it. It is given up while that
// still counts as progress.
func (c *seedCheckpoint) keepMoving(ctx context.Context, decisions *decisionSpool) error {
	r := c.reconcile
	if r == nil || c.coverage.InventoryComplete && c.stop == nil && !r.pending {
		return nil
	}
	left, before := c.crashes.progress.before(c.coverage.Ordinal)
	shrank := func() bool { return left < 0 || r.remaining < left }
	if !shrank() && before+1 >= partsWithoutProgress && !c.autoSlice() {
		type late struct {
			file   backupFile
			reason string
		}
		var waiting []late
		if err := decisions.each(ctx, func(_ uint64, d fileDecision) error {
			if d.kind != slotUpload || len(waiting) == maxHeldUploads {
				return nil
			}
			key := journalLookupKey(d.file)
			tries, err := c.crashes.lookup(key)
			// One that is outstanding already is not part of the work left.
			if err == nil && tries.open() && tries.LongestWindow > 0 && !c.named[key] {
				waiting = append(waiting, late{d.file, tries.givenUp()})
			}
			return err
		}); err != nil {
			return err
		}
		// The largest is the least likely to fit another time.
		slices.SortStableFunc(waiting, func(a, b late) int { return cmp.Compare(b.file.size, a.file.size) })
		for _, w := range waiting {
			if shrank() {
				break
			}
			if err := c.outstanding(w.file, w.reason); err != nil {
				return err
			}
			r.remaining -= max(0, w.file.size)
		}
	}
	stuck := before + 1
	if shrank() {
		stuck = 0
	}
	c.crashes.progress = &seedProgress{Ordinal: c.coverage.Ordinal, Left: r.remaining, Stuck: stuck,
		PriorLeft: left, PriorStuck: before, Longest: max(c.longest, c.crashes.progress.longest())}
	return c.crashes.saveRate(c.crashes.rate)
}
