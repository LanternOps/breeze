package backup

import (
	"context"
	"errors"
	"iter"
	"path"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// streamPass borrows the walk's workspace and the open journal. Only the
// synchronous resume traversal can write evidence. The lookahead traversal
// reads the same ordered inputs but never touches the current visit.
type streamPass struct {
	dir      *extsort.Dir
	budget   int
	id       string
	provider providers.BackupProvider
	journal  *snapshotJournal
	hash     func(string) uint64
}

// orderedMatch advances a right-hand cursor only past smaller keys. Holding
// the match through the next walk row is essential for overlapping roots.
func orderedMatch[T any](ctx context.Context, drain func(func(T) error) error, key func(T) string) (func(string) (*T, error), func(*error)) {
	var readErr error
	stopped := errors.New("stop join cursor")
	next, stop := iter.Pull(func(yield func(T) bool) {
		readErr = drain(func(v T) error {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			if !yield(v) {
				return stopped
			}
			return nil
		})
	})
	var held *T
	return func(target string) (*T, error) {
			for held == nil || key(*held) < target {
				v, ok := next()
				if !ok {
					return nil, readErr
				}
				held = &v
			}
			if key(*held) == target {
				return held, nil
			}
			return nil, nil
		}, func(err *error) {
			stop()
			if readErr != nil && readErr != stopped && !errors.Is(*err, readErr) {
				*err = errors.Join(*err, readErr)
			}
		}
}

type joinWalk struct {
	sorted            *extsort.Sorter
	resumed, examined taintedOrdinals
}

func (w *joinWalk) each(ctx context.Context, j *snapshotJournal, visit func(backupFile, uint64, *journalEntryLine) error) (err error) {
	var lookup func(string) (*journalEntryLine, error)
	if j != nil && j.replay != nil {
		var finish func(*error)
		lookup, finish = orderedMatch(ctx, j.replay.Drain, func(l journalEntryLine) string { return journalEntryKey(l.SnapshotFile) })
		defer finish(&err)
	}
	var group, index uint64
	var last string
	return w.sorted.Drain(func(b []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		k := walkKey(b)
		if k == nil {
			return errInvalidWalkRecord
		}
		file, _, err := decodeWalkRecord(b[4+len(k):])
		if err != nil {
			return err
		}
		key := string(k)
		if key != last {
			group, last = index, key
		}
		index++
		var line *journalEntryLine
		if lookup != nil {
			line, err = lookup(key)
			if err != nil {
				return err
			}
		}
		return visit(file, group, line)
	})
}

// A repeat can occur far after the first visit in emission order. Only
// evidence can change before uploads. Retain the verdict and timestamp
// for repeated matches, never file names, digests or whole journal lines.
type repeatProof struct {
	changed, cleared, keepUpload bool
	check                        storedObjectCheck
	at                           int64
}

func (r repeatProof) apply(line *journalEntryLine, generation string) {
	if !r.changed {
		return
	}
	if r.cleared {
		line.Verification = nil
		return
	}
	rec := &journalVerification{StoredObjectCheck: r.check, VerifiedAt: time.Unix(0, r.at).UTC(), BaseGeneration: generation}
	if r.keepUpload {
		rec.Upload = line.Verification.Upload
	}
	line.Verification = rec
}

func (r *repeatProof) save(proof *journalVerification) {
	r.changed = true
	r.cleared = proof == nil
	if proof != nil {
		r.keepUpload = proof.Upload != nil
		r.at = proof.VerifiedAt.UnixNano()
		r.check = proof.StoredObjectCheck
	}
}

// Match by join key but visit in the original walk order: both the
// sequence of journal appends and the provider's windows depend on it.
// Delay one match to assign compact slots only to overlapping roots.
func (w *joinWalk) matches(ctx context.Context, j *snapshotJournal, out *decisionSpool) ([]repeatProof, error) {
	var pending fileDecision
	var repeats []repeatProof
	err := w.each(ctx, j, func(f backupFile, group uint64, line *journalEntryLine) error {
		if line == nil {
			return nil
		}
		d := fileDecision{file: f, group: group, journal: line}
		if pending.journal != nil {
			if pending.group == group {
				if pending.duplicate == 0 {
					repeats = append(repeats, repeatProof{})
					pending.duplicate = len(repeats)
				}
				d.duplicate = pending.duplicate
			}
			if err := out.add(pending); err != nil {
				return err
			}
		}
		pending = d
		return nil
	})
	if err == nil && pending.journal != nil {
		err = out.add(pending)
	}
	return repeats, err
}

// A resumedFiles hit in the oracle applies to every occurrence, even one
// that preceded the successful check. Keep one bit at the group's first
// ordinal and replay the ordered walk after all checks have finished.
func (w *joinWalk) resume(ctx context.Context, p streamPass, s *decisionSpool) (err error) {
	v := s.verifier
	j := p.journal
	matches := &decisionSpool{sorted: p.dir.New(p.budget, walkLess)}
	defer func() { err = errors.Join(err, matches.Close()) }()
	repeats, err := w.matches(ctx, j, matches)
	s.resumeSpilled = matches.sorted.Spilled()
	if err != nil {
		return err
	}
	ahead := func(yield func(journalEntryLine) error) error {
		return matches.each(ctx, func(_ uint64, d fileDecision) error {
			line := d.journal
			if line.Size != d.file.size || !line.ModTime.Equal(d.file.modTime) {
				return nil
			}
			// Seed HEAD batches consult the proof at the time the window
			// opens. A prior visit through a different root may have
			// cleared it. Download planning uses open-time evidence.
			if v.seed && d.duplicate != 0 {
				repeats[d.duplicate-1].apply(line, v.generation)
			}
			return yield(*line)
		})
	}
	var visiting fileDecision
	drive := func(yield func(journalEntryLine) error) error {
		return matches.each(ctx, func(_ uint64, d fileDecision) error {
			line := d.journal
			if d.duplicate != 0 {
				repeats[d.duplicate-1].apply(line, v.generation)
			}
			key := journalLookupKey(d.file)
			// Only the driver writes. Stamp after all prior keys' writes,
			// never when the read-only lookahead pulled this line.
			line.joinedSeq = j.evidenceSeq
			j.current = line
			var err error
			if _, ok := j.Lookup(key, d.file.size, d.file.modTime); !ok {
				j.clearVerification(key, *line)
			} else {
				visiting = d
				err = yield(*line)
			}
			if d.duplicate != 0 && j.evidenceSeq != line.joinedSeq {
				repeats[d.duplicate-1].save(j.current.Verification)
			}
			return err
		})
	}
	return v.visitJoinedReplay(ctx, p.provider, ahead, drive, func(line journalEntryLine) error {
		reuse, _, err := v.reusable(ctx, visiting.file, line.SnapshotFile)
		if err != nil {
			return err
		}
		w.examined.mark(visiting.group)
		if reuse {
			w.resumed.mark(visiting.group)
		}
		return nil
	})
}

func (p streamPass) join(ctx context.Context, walk *walkSink, base *baseSpool) (_ *decisionSpool, err error) {
	if ctx.Err() != nil {
		return nil, errBackupStopped
	}
	if p.hash == nil {
		p.hash = foldedPathHash
	}
	if p.budget <= 0 {
		p.budget = extsort.DefaultBudget
	}
	p.budget = max(1, p.budget/4)
	s := &decisionSpool{sorted: p.dir.New(p.budget, walkLess), prefix: path.Join(snapshotRootDir, p.id)}
	s.planner, _ = unwrapProvider(p.provider).(providers.UploadPlanner)
	defer func() {
		if err != nil {
			err = errors.Join(err, s.Close())
		}
	}()
	w := joinWalk{sorted: p.dir.New(p.budget, walkLess), resumed: make(taintedOrdinals, (walk.seq+63)/64), examined: make(taintedOrdinals, (walk.seq+63)/64)}
	defer func() { err = errors.Join(err, w.sorted.Close()) }()
	// H1 drains in emission order, keeping the first walked snapshot
	// path. The stable re-sort preserves that order within each join key.
	err = walk.drain(func(f backupFile) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		b, err := encodeWalkRecord(f, 0)
		if err != nil {
			return err
		}
		return w.sorted.Add(append(spoolKey(journalLookupKey(f)), b...))
	})
	if err != nil {
		return nil, err
	}
	s.joinSpilled = w.sorted.Spilled()
	if p.journal != nil && p.journal.replay != nil {
		s.verifier = newResumeVerifier(p.journal, p.provider, p.id)
		if err := w.resume(ctx, p, s); err != nil {
			return nil, err
		}
	}
	var lookup func(string) (*SnapshotFile, error)
	if base != nil {
		var finish func(*error)
		lookup, finish = orderedMatch(ctx, base.Drain, journalEntryKey)
		defer finish(&err)
	}
	err = w.each(ctx, p.journal, func(f backupFile, group uint64, line *journalEntryLine) error {
		d := fileDecision{file: f, journal: line, examined: w.examined.has(group)}
		switch {
		case f.kind != "":
			d.kind = slotContentless
		case w.resumed.has(group):
			d.kind = slotResumed
		default:
			if lookup != nil {
				var err error
				d.base, err = lookup(journalLookupKey(f))
				if err != nil {
					return err
				}
			}
			if s.planner != nil {
				d.decide()
				if d.kind == slotUpload {
					s.plannedBytes += max(0, f.size)
				}
			}
		}
		return s.add(d)
	})
	if err != nil {
		return nil, err
	}
	if err := s.prepareClaims(ctx, p); err != nil {
		return nil, err
	}
	return s, nil
}
