package backup

import (
	"context"
	"errors"
	"fmt"
	"iter"
	"os"
	"path"
	"runtime/debug"
	"slices"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

// streamPass borrows the walk's workspace and the open journal. Only the
// synchronous resume traversal can write evidence. The lookahead traversal
// reads the same ordered inputs but never touches the current visit.
type streamPass struct {
	resumePlain  bool
	checked      func()
	seed         *seedCheckpoint
	dir          *extsort.Dir
	workspace    *fileSpool
	markVerified func(int64)
	budget       int
	id           string
	provider     providers.BackupProvider
	journal      *snapshotJournal
	hash         func(string) uint64

	sourceLiveness sourceLivenessFn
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
	names             *autoSelection
	sorted            *extsort.Sorter
	resumed, examined taintedOrdinals
}

func (w *joinWalk) each(ctx context.Context, j *snapshotJournal, visit func(backupFile, uint64, *journalEntryLine) error) (err error) {
	var lookup func(string) (*journalEntryLine, error)
	if j != nil && j.replay != nil {
		var finish func(*error)
		lookup, finish = orderedMatch(ctx, j.replay.Drain, func(l journalEntryLine) string { return w.names.liveKey(journalEntryKey(l.SnapshotFile)) })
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
// Zero means unchanged and one means retracted. For new proofs the
// low bits identify the verdict and the high bit preserves upload evidence.
type repeatProof [9]byte

const repeatUpload = 0x80

var repeatVerdicts = [...]storedObjectCheck{storedCheckNone, storedCheckOK, storedCheckMismatch, storedCheckMissing}

type repeatProofs struct {
	memory    []repeatProof
	file      *os.File
	workspace *fileSpool
}

func (p streamPass) openRepeatProofs(n int) (*repeatProofs, error) {
	r := &repeatProofs{workspace: p.workspace}
	size := int64(n) * int64(len(repeatProof{}))
	if size <= int64(p.budget/4) {
		r.memory = make([]repeatProof, n)
		return r, nil
	}
	w := p.workspace
	if w == nil {
		return nil, errors.New("missing repeat proof workspace")
	}
	if err := w.checkSpace(uint64(size)); err != nil {
		return nil, err
	}
	file, err := w.run.OpenFile("repeat-proofs", os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return nil, extsort.WriteError(w.path, uint64(size), err)
	}
	r.file = file
	// Initialize the entire table before random reads, including on
	// platforms where extending the file leaves the new bytes undefined.
	var zeros [32 << 10]byte
	for remaining := size; remaining > 0; {
		n, err := file.Write(zeros[:min(int64(len(zeros)), remaining)])
		if err != nil {
			return nil, errors.Join(extsort.WriteError(w.path, uint64(remaining), err), r.Close())
		}
		remaining -= int64(n)
	}
	return r, nil
}

func (r *repeatProofs) Close() error {
	if r.file == nil {
		return nil
	}
	err := r.file.Close()
	r.file = nil
	return errors.Join(extsort.WriteError(r.workspace.path, 9, err), r.workspace.run.Remove("repeat-proofs"))
}

func (r *repeatProofs) apply(i int, line *journalEntryLine, generation string) error {
	var proof repeatProof
	if r.file == nil {
		proof = r.memory[i]
	} else if _, err := r.file.ReadAt(proof[:], int64(i)*int64(len(proof))); err != nil {
		return err
	}
	switch proof[0] {
	case 0:
		return nil
	case 1:
		line.Verification = nil
		return nil
	}
	index := int(proof[0]&^repeatUpload) - 2
	if index < 0 || index >= len(repeatVerdicts) {
		return errInvalidWalkRecord
	}
	rec := &journalVerification{StoredObjectCheck: repeatVerdicts[index], VerifiedAt: time.Unix(0, int64(walkOrder.Uint64(proof[1:]))).UTC(), BaseGeneration: generation}
	if proof[0]&repeatUpload != 0 {
		if line.Verification == nil {
			return errInvalidWalkRecord
		}
		rec.Upload = line.Verification.Upload
	}
	line.Verification = rec
	return nil
}

func (r *repeatProofs) save(i int, v *journalVerification) error {
	proof := repeatProof{1}
	if v != nil {
		index := slices.Index(repeatVerdicts[:], v.StoredObjectCheck)
		if index < 0 {
			return errInvalidWalkRecord
		}
		proof[0] = byte(index + 2)
		if v.Upload != nil {
			proof[0] |= repeatUpload
		}
		walkOrder.PutUint64(proof[1:], uint64(v.VerifiedAt.UnixNano()))
	}
	if r.file == nil {
		r.memory[i] = proof
		return nil
	}
	_, err := r.file.WriteAt(proof[:], int64(i)*int64(len(proof)))
	return extsort.WriteError(r.workspace.path, uint64(len(proof)), err)
}

// Match by join key but visit in the original walk order: both the
// sequence of journal appends and the provider's windows depend on it.
// Delay one match to assign compact slots only to overlapping roots.
func (w *joinWalk) matches(ctx context.Context, j *snapshotJournal, out *decisionSpool) (int, error) {
	var pending fileDecision
	var repeats int
	err := w.each(ctx, j, func(f backupFile, group uint64, line *journalEntryLine) error {
		if line == nil {
			return nil
		}
		d := fileDecision{file: f, group: group, journal: line}
		if pending.journal != nil {
			if pending.group == group {
				if pending.duplicate == 0 {
					repeats++
					pending.duplicate = repeats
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
	slots, err := w.matches(ctx, j, matches)
	s.resumeSpilled = matches.sorted.Spilled()
	if err != nil {
		return err
	}
	repeats, err := p.openRepeatProofs(slots)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, repeats.Close()) }()
	s.repeatSpilled = repeats.file != nil
	// With overlapping roots, a visit in this window can retract the proof
	// for a later occurrence. Plan its next window after those writes.
	v.deferLookahead = slots > 0
	v.readAhead = p.seed == nil
	planned := make(taintedOrdinals, slots/64+1)
	ahead := func(yield func(journalEntryLine) error) error {
		return matches.each(ctx, func(i uint64, d fileDecision) error {
			line := d.journal
			line.position = i + 1
			if line.Size != d.file.size || !line.ModTime.Equal(d.file.modTime) {
				return nil
			}
			// Seed HEAD batches consult the proof at the time the window
			// opens. A prior visit through a different root may have
			// cleared it. Download planning uses open-time evidence.
			if v.seed && d.duplicate != 0 {
				if err := repeats.apply(d.duplicate-1, line, v.generation); err != nil {
					return err
				}
			}
			// Read ahead for the first visit only. A later one finds the
			// record that visit left, or does its own reads.
			if d.duplicate == 0 || !planned.has(uint64(d.duplicate)) {
				line.source = d.file.sourcePath
			}
			if d.duplicate != 0 {
				planned.mark(uint64(d.duplicate))
			}
			return yield(*line)
		})
	}
	var visiting fileDecision
	drive := func(yield func(journalEntryLine) error) error {
		return matches.each(ctx, func(i uint64, d fileDecision) error {
			line := d.journal
			line.position = i + 1
			if d.duplicate != 0 {
				if err := repeats.apply(d.duplicate-1, line, v.generation); err != nil {
					return err
				}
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
				err = errors.Join(err, repeats.save(d.duplicate-1, j.current.Verification))
			}
			return err
		})
	}
	return v.visitJoinedReplay(ctx, p.provider, ahead, drive, func(line journalEntryLine) error {
		checkCtx := ctx
		// Same-job ordinary replay hashes the local file only. An exhausted
		// storage budget must not turn a local match into another upload.
		if p.seed != nil && p.seed.dispatch != nil && (p.seed.autoSlice() && v.verifyStored ||
			v.plainReconcile(line.SnapshotFile) || v.seed && v.seedCandidate(journalLookupKey(visiting.file), line.SnapshotFile)) {
			run := p.seed.dispatch
			if run.reason != "" {
				return nil
			}
			if why := run.check(); why != "" {
				run.reason = why
				return nil
			}
			checkCtx = run.work
		}
		reuse, checked, err := v.reusable(checkCtx, visiting.file, line.SnapshotFile)
		if err != nil && p.seed != nil && p.seed.dispatch != nil && ctx.Err() == nil && !errors.Is(err, errSourceSnapshotGone) {
			run := p.seed.dispatch
			switch {
			case errors.Is(err, providers.ErrSeedCallsLimit):
				run.reason = "calls"
			case errors.Is(err, providers.ErrSeedObjectsLimit):
				run.reason = "objects"
			case run.interrupted() != "":
				run.reason = run.interrupted()
			default:
				return err
			}
			return nil
		}
		if err != nil {
			return err
		}
		w.examined.mark(visiting.group)
		if checked && p.markVerified != nil {
			p.markVerified(visiting.file.size)
		}
		if reuse && (p.seed == nil || p.seed.autoSlice() || s.seedReceiptMatches(visiting.file, line)) {
			if !w.resumed.has(visiting.group) {
				s.resumedCount++
			}
			s.resumedBytes += line.Size
			w.resumed.mark(visiting.group)
		}
		return nil
	})
}

func joinSortBudget(budget int) int {
	if budget <= 0 {
		budget = extsort.DefaultBudget
	}
	return max(1, budget/4)
}

func (p streamPass) join(ctx context.Context, walk *walkSink, base *baseSpool) (_ *decisionSpool, err error) {
	if ctx.Err() != nil {
		return nil, errBackupStopped
	}
	if p.hash == nil {
		p.hash = foldedPathHash
	}
	p.budget = joinSortBudget(p.budget)
	s := &decisionSpool{sorted: p.dir.New(p.budget, walkLess), prefix: path.Join(snapshotRootDir, p.id)}
	s.planner, _ = unwrapProvider(p.provider).(providers.UploadPlanner)
	if r := recoveryFor(p.journal, s.planner); r != nil {
		s.recoverer = r

	}
	defer func() {
		if err != nil {
			err = errors.Join(err, s.Close())
		}
	}()
	var names *autoSelection
	if base != nil {
		names = base.names
	}
	w := joinWalk{names: names, sorted: p.dir.New(p.budget, walkLess), resumed: make(taintedOrdinals, (walk.seq+63)/64), examined: make(taintedOrdinals, (walk.seq+63)/64)}
	defer func() { err = errors.Join(err, w.sorted.Close()) }()
	// H1 drains in emission order, keeping the first walked snapshot
	// path. The stable re-sort preserves that order within each join key.
	err = walk.drainSlots(func(f backupFile) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		b, err := encodeWalkRecord(f, 0)
		if err != nil {
			return err
		}
		return w.sorted.Add(append(spoolKey(names.liveKey(journalLookupKey(f))), b...))
	})
	if err != nil {
		return nil, err
	}
	s.joinSpilled = w.sorted.Spilled()
	if p.journal != nil && p.journal.replay != nil {
		s.verifier = newResumeVerifier(p.journal, p.provider, p.id)
		s.verifier.sourceLiveness = p.sourceLiveness
		s.verifier.resumePlain = p.resumePlain && p.seed != nil && p.seed.reconcile != nil
		err := w.resume(ctx, p, s)
		s.verifier.summarizeUnreadable()
		if err != nil {
			return nil, err
		}
	}
	var lookup func(string) (*SnapshotFile, error)
	if base != nil {
		var finish func(*error)
		lookup, finish = orderedMatch(ctx, base.Drain, names.entryKey)
		defer finish(&err)
	}
	err = w.each(ctx, p.journal, func(f backupFile, group uint64, line *journalEntryLine) error {
		// Seed coverage is by exact live name. Leave covered entries untouched
		// until reconciliation, including directories and overlapping roots.
		if p.seed != nil && p.seed.reconcile == nil && lookup != nil {
			covered, err := lookup(names.liveKey(journalLookupKey(f)))
			if err != nil {
				return err
			}
			if covered != nil {
				if p.checked != nil {
					p.checked()
				}
				return nil
			}
		}
		d := fileDecision{file: f, journal: line, examined: w.examined.has(group)}
		switch {
		case f.kind != "":
			d.kind = slotContentless
		case w.resumed.has(group) && (p.seed == nil || p.seed.autoSlice() || line != nil && s.seedReceiptMatches(f, *line)):
			d.kind = slotResumed
			if (p.seed == nil || p.seed.autoSlice()) && line != nil && (line.SeedRoot != "" || line.CapturedLive) {
				// A seed receipt can outlive the series. Keep its capture
				// metadata out of an ordinary manifest.
				receipt := *line
				receipt.stripSeedMetadata()
				d.journal = &receipt
			}
		default:
			if lookup != nil && (p.seed == nil || p.seed.reconcile != nil) {
				var err error
				d.base, err = lookup(names.liveKey(journalLookupKey(f)))
				if err != nil {
					return err
				}
			}
			// Reconciliation requires capture even for a timestamp-only change.
			if p.seed != nil && !p.seed.autoSlice() && d.base != nil && (!d.base.HasContent() || !d.base.ModTime.Equal(f.modTime)) {
				d.base = nil
			}
			if s.planner != nil || p.seed != nil {
				d.decide()
				if d.base != nil && comparisonFailed(f, *d.base, d.kind == slotReference, d.hashed) {
					if gone := p.sourceLiveness.gone(f.sourcePath); gone != nil {
						return gone
					}
				}
				if d.kind == slotUpload {
					s.plannedBytes += max(0, f.size)
					if p.seed.autoSlice() {
						// The replayable tail now distinguishes actual uploads from
						// references. Do not hash a changed file again at emission.
						d.base = nil
					}
				}
			}
		}
		if p.checked != nil {
			p.checked()
		}
		return s.add(d)
	})
	if err != nil {
		return nil, err
	}
	if p.seed != nil && p.seed.dispatch != nil && p.seed.dispatch.order != nil {
		if err := p.seed.dispatch.order.reorder(ctx, p, s); err != nil {
			return nil, err
		}
	}
	if err := s.prepareClaims(ctx, p); err != nil {
		return nil, err
	}
	return s, nil
}

type resultConsumerKey struct{}
type spillBudgetKey struct{}

// WithResultConsumer scopes command serialization to this run. The index
// borrows the open workspace and must not escape consume.
func WithResultConsumer(ctx context.Context, consume func(*BackupJob, error, ResultFileIndex)) context.Context {
	return context.WithValue(ctx, resultConsumerKey{}, consume)
}

// streamRun owns resources through command serialization.
type streamRun struct {
	resumePlain  bool                              // exercise cross-mode journal replay before rollout
	seedNow      func() time.Time                  // synthetic dispatch clock for series tests
	mountStat    func(string) (os.FileInfo, error) // synthetic device IDs for series tests
	nameStat     func(string) (os.FileInfo, error) // synthetic folder lookups for series tests
	readDir      func(*os.File, int) ([]os.DirEntry, error)
	dropSeed     bool
	seed         *seedCheckpoint
	seedVisit    func(seedinventory.Record) error // test observer for pending inventory records
	source       func(*walkSink) error            // synthetic walk for the whole-run memory gate
	budget       int
	consume      func(*BackupJob, error, ResultFileIndex)
	workspace    *fileSpool
	result       streamResult
	walk         *walkSink
	base         *baseSpool
	reason       string
	scanCount    int
	directErrors []error
	directBytes  int
	scanDetails  []error
	shadows      map[string]string
	spilled      bool
	oldLimit     int64

	takenOverID   string     // reservation continued from a different job in this run
	priorAttempt  *BackupJob // only the job identity, start and transfer total carry over
	retryOrdinary bool       // discard this trial before delivering any result
}

// Tests exercise the rollout behavior on continuations too, where the
// dispatch block no longer carries AutoSlice.
func (r *streamRun) autoSliceEnabled() bool {
	return SeedAutoSliceEnabled || r.resumePlain
}

func (r *streamRun) spill() {
	if !r.spilled {
		r.oldLimit = debug.SetMemoryLimit(1 << 30)
		r.spilled = true
	}
}

func (r *streamRun) close() (err error) {
	if r.spilled {
		defer debug.SetMemoryLimit(r.oldLimit)
	}
	if r.result.reader != nil {
		err = r.result.reader.Close()
	}
	if r.seed != nil {
		err = errors.Join(err, r.seed.entries.Close())
		if rec := r.seed.reconcile; rec != nil {
			err = errors.Join(err, rec.evidence.Close(), rec.emission.Close())
			if rec.folded != nil {
				err = errors.Join(err, rec.folded.Close())
			}
		}
		if d := r.seed.dispatch; d != nil && d.order != nil {
			err = errors.Join(err, d.order.labels.Close())
		}
	}
	if r.walk != nil {
		err = errors.Join(err, r.walk.sorted.Close())
	}
	if r.base != nil {
		err = errors.Join(err, r.base.Close())
	}
	if r.workspace != nil {
		err = errors.Join(err, r.workspace.Close())
	}
	return err
}

var errAutoCheckpointBase = errors.New("base_unavailable: the previous backup is still in progress. Retry after it completes")
var errTrialUnavailable = errors.New("could not prepare the backup manifest. The backup was not published. Check free space and permissions in the local work folder, then retry")

func (r *streamRun) prepare(ctx context.Context, m *BackupManager, root *os.Root) error {
	var size, count uint64
	// Estimate replay without opening, consuming or modifying a checkpoint.
	if root != nil {
		name := journalFileName(journalIdentity(m.config.Provider, m.config.Paths))
		if info, err := root.Lstat(name); err == nil && info.Mode().IsRegular() {
			size = uint64(info.Size())
		}
	}
	if len(m.config.Paths) > 0 {
		opts := r.workspace.baseOptions(r.budget)
		var err error
		if cfg := m.config.Seed; !r.dropSeed && cfg != nil && cfg.Block != nil {
			block := cfg.Block
			if block.BaseSnapshotID != nil {
				// Validate before probing the destination. Even a later decline
				// must not turn an unverified checkpoint into a full backup.
				att := m.config.BaseAttestation
				if att == nil || block.BaseManifestSHA256 == nil || *block.BaseManifestSHA256 != att.ManifestSHA256 || m.config.BaseSnapshotID == nil || *m.config.BaseSnapshotID != *block.BaseSnapshotID {
					return errors.New("base_unavailable: inconsistent seed base attestation")
				}
				opts.checkpoint = true
				opts.ordinaryOrder = block.AutoSlice
				if block.AutoSlice {
					opts.auto = m.autoSelection(ctx)
				} else if block.SliceKind == "reconcile" && r.autoSliceEnabled() {
					opts.auto = m.selectionNames(ctx)
				}
				if opts.auto != nil && r.nameStat != nil {
					opts.auto.stat = r.nameStat
				}
				if block.SeriesID == nil {
					opts.ordinaryFallback = &r.dropSeed
				}
				r.base, r.reason, err = opts.server(ctx, m.config.Provider, *block.BaseSnapshotID, m.runBackupIdentity(), m.config.BaseAttestation)
				if err != nil {
					return fmt.Errorf("base_unavailable: %w", err)
				}
				if block.AutoSlice && r.base != nil && r.base.metadata.CoverageKind == checkpointKind {
					return errAutoCheckpointBase
				}
				if r.base == nil && !r.dropSeed {
					return errors.New("base_unavailable: seed manifest missing or invalid")
				}
			} else if block.SliceKind == "reconcile" || block.SliceKind == "seed" && block.Ordinal > 1 || block.BaseManifestSHA256 != nil || m.config.BaseSnapshotID != nil && *m.config.BaseSnapshotID != "" {
				return errors.New("base_unavailable: missing seed base id")
			}
		} else if id := m.config.BaseSnapshotID; id != nil {
			if r.dropSeed {
				opts.auto = m.retrySelection(ctx)
			}
			r.base, r.reason, err = opts.server(ctx, m.config.Provider, *id, m.runBackupIdentity(), m.config.BaseAttestation)
		} else {
			r.base, r.reason, err = opts.legacy(ctx, m.config.Provider, m.runBackupIdentity())
		}
		if err != nil {
			return err
		}
		if r.base != nil {
			count = r.base.count
			r.workspace.names = r.base.names
		}
	}
	// A fresh dispatch has no prior walk count. Use at least one row per
	// configured root, then recheck with the exact walk before joining.
	r.workspace.seedCoverage = !r.dropSeed && m.config.Seed != nil && m.config.Seed.Block != nil
	return r.workspace.checkProjection(uint64(len(m.config.Paths)), count, size, 0)
}

func (r *streamRun) previous() (*Snapshot, string) {
	if r.base == nil {
		return nil, r.reason
	}
	if b := r.base; b.candidates > 0 {
		log.Info("using previous manifest for incremental reference dedupe",
			"baseSnapshotId", b.id, "baseTimestamp", b.legacyTimestamp, "candidates", b.candidates, "skippedForeign", b.skippedForeign)
	}
	return &Snapshot{ID: r.base.id}, r.reason
}

func (r *streamRun) recordScan(err error) {
	for _, e := range flattenJoinedErrors(err) {
		// Direct callers inspect the joined error on successful small runs.
		// Cap that compatibility copy independently of the five wire samples.
		if r.consume == nil && len(r.directErrors) == r.scanCount {
			r.directBytes += len(e.Error()) + 1
			if r.directBytes <= 64<<10 {
				r.directErrors = append(r.directErrors, e)
			}
		}
		r.scanCount++
		if len(r.scanDetails) < maxUploadFailureDetails {
			r.scanDetails = append(r.scanDetails, e)
		}
	}
}

// deliver runs before close even on an early return. State-only runs
// have no file pass and carry an explicit empty array.
func (r *streamRun) deliver(job *BackupJob, err error) {
	index := r.result.index
	if index.spilled {
		r.spill()
	}
	if job.Snapshot != nil && index.reader == nil {
		index = manifestIndex{reader: strings.NewReader("[]"), length: 2}
	}
	index.spilled = r.spilled
	if r.consume != nil {
		r.consume(job, err, index)
	}
}

// Preserve the sampled causes for errors.Is and the ordinary summary path.
// A failed run has no warning field on the wire, so its error needs the count.
type streamScanError struct {
	details []error
	count   int
}

func (e streamScanError) Error() string   { return scanErrorSummary(e.details, e.count) }
func (e streamScanError) Unwrap() []error { return e.details }
