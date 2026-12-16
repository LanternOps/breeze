package backup

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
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
			return yield(row{label, raw})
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
			return p.seed.outstanding(backupFile{sourcePath: live, snapshotPath: label}, "unreadable")
		}
		return add(walkOrder.Uint64(record[4+len(label):]), match.raw)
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
	startedUpload  time.Time
}

func startSeedDispatch(ctx context.Context, b *SeedBlock, provider providers.BackupProvider) (*seedDispatch, func()) {
	d := &seedDispatch{seedAdmission: newSeedAdmission(b, unwrapProvider(provider), time.Now), grace: time.Duration(b.StopPublishSeconds) * time.Second}
	if d.grace <= 0 {
		d.grace = 15 * time.Minute
	}
	d.publish, d.finish = context.WithCancel(ctx)
	d.work, d.cancel = context.WithCancel(d.publish)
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
			timer := time.NewTimer(min(time.Second, d.deadline().Sub(d.now().Round(0))))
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

func (c *seedCheckpoint) outstanding(file backupFile, reason string) error {
	key := journalLookupKey(file)
	if err := c.crashes.record(key, reason); err != nil {
		return err
	}
	if len(c.coverage.Outstanding) < coverageSampleLimit {
		if !utf8.ValidString(key) {
			key = fmt.Sprintf("%+q", key)
		}
		c.coverage.Outstanding = append(c.coverage.Outstanding, SeedOutstanding{Path: key, Reason: reason})
	}
	return nil
}

func (c *seedCheckpoint) selectFile(d fileDecision) (bool, error) {
	run := c.dispatch
	f := d.file
	key := journalLookupKey(f)
	if run.reason != "" {
		return false, errSliceEnd
	}
	if reason := run.interrupted(); reason != "" {
		run.reason = reason
		return false, errSliceEnd
	}
	if !utf8.ValidString(key) || !utf8.ValidString(f.snapshotPath) {
		return false, c.outstanding(f, "unreadable")
	}
	if d.kind != slotUpload {
		return true, nil
	}
	reason, err := c.crashes.reason(key)
	if err != nil {
		return false, err
	}
	if reason != "" {
		return false, c.outstanding(f, reason)
	}
	switch why := run.admit(f.size); why {
	case "too_large_for_session":
		return false, c.outstanding(f, why)
	case "":
	default:
		run.reason = why
		return false, errSliceEnd
	}
	if err := c.crashes.begin(key); err != nil {
		return false, err
	}
	run.startedUpload = run.now()
	return true, nil
}

func (c *seedCheckpoint) settle(f backupFile, out fileUploadOutcome) error {
	run := c.dispatch
	if err := c.crashes.end(); err != nil {
		return err
	}
	if out.err == nil && !out.stopped && out.endRun == nil && out.sourceGone == nil && out.writerStillActive == nil {
		run.observe(out.stored.Size, run.now().Sub(run.startedUpload))
		return nil
	}
	if reason := run.interrupted(); reason != "" && out.writerStillActive == nil && out.sourceGone == nil && out.endRun == nil {
		run.reason = reason
		c.pending(f)
		if reason == "session_time" && run.dedicated {
			return c.outstanding(f, "too_large_for_session")
		}
		if reason == "hard_stop" && run.rate() == 0 && f.size > 0 {
			return c.crashes.saveRate(run.retryRate(f.size))
		}
		return nil
	}
	if seedSourceFailure(out.err, f.sourcePath) {
		return c.outstanding(f, "unreadable")
	}
	return nil
}

// A storage-side permission error or missing directory must never retire
// source files for the remainder of a series.
func seedSourceFailure(err error, source string) bool {
	e, ok := errors.AsType[*os.PathError](err)
	return ok && e.Path == source && !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded)
}
